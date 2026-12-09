/**
 * The release workflow's smoke test (`.github/workflows/pult-release.yml`),
 * modelled on upstream's `scripts/smoke-desktop-app.ts`: mounts Pult.app's
 * dmg, launches the app against a temporary `T3CODE_HOME` seeded with
 * upstream's fixture database, attaches to its window through Chromium's
 * DevTools port (a packaged build's main process ignores the inspector flag
 * Playwright's `_electron.launch` needs), and passes once the page is connected to the
 * app's own server (`html[data-pult-local="connected"]`), the fixture's
 * thread is in the panel, and the server lists its bundled `pult` plugin as
 * loaded, its `about` listing `stars`. First, the shipped example watcher passes the watcher check:
 * the check's child (`dist/watcherCheck.mjs`), run as `pult_watcher_check` runs it, under the app's
 * Electron as Node, typechecks it against the declarations the app ships and runs its tests. A build
 * whose server, plugin, page or watcher typecheck cannot start fails here, before it is published.
 *
 *   node apps/pult/desktop/scripts/smoke.ts --dmg <Pult-x.y.z-arm64.dmg> [--artifacts-dir <dir>]
 *
 * On failure the artifacts directory holds a screenshot of the window and the
 * server's logs.
 *
 * It runs on Pult's own runner, a Mac in use beside an installed Pult
 * (monore `pult/tasks/release-on-own-runner.task`), so the app under test keeps
 * apart from it: its `userData` is a temporary folder (Chromium's
 * `--user-data-dir`, which the desktop main honours), and with it the
 * single-instance lock; its server's home is another (`T3CODE_HOME`); none of
 * the runner's `T3CODE_*` settings reach it, so its server scans for a free
 * port from 3773 and its updater stays off; Chromium's mock Keychain
 * (`--use-mock-keychain`) keeps its safe storage off the installed app's
 * `pult Safe Storage` item; a marker in its home keeps it from installing the
 * `t3` command on its first launch. At the end, a failure or a signal to this
 * script included, it quits the app (SIGTERM), then kills the process group
 * the app leads, nothing found by name; the server, in a group of
 * its own, stops once it loses the app (`apps/server/src/launcherWatch.ts`).
 * It takes the bundle off Launch Services, which registered it at its
 * launch. A mount it cannot detach fails the test, naming it.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";

import { type Browser, chromium, type Page } from "playwright-core";

import { APP_SCHEME } from "../../src/identity.ts";

const root = NodePath.resolve(import.meta.dirname, "../../../..");
// An older schema on purpose: the packaged server migrates it forward, as for every upgrading user.
const FIXTURE_DB = NodePath.join(root, "scripts/fixtures/desktop-launch/statev2.sqlite");
const THREAD_TITLE = "Release launch check";
// Only the app's window is on it: its others, such as "could not start", are `data:` pages.
const APP_URL = `${APP_SCHEME}://app/`;
const STEP_TIMEOUT_MS = 90_000;
/** `pult_watcher_check`'s own deadline (`plugins/pult/src/watchers/check.ts`). */
const WATCHER_CHECK_TIMEOUT_MS = 5 * 60_000;

/** The part of upstream's `window.desktopBridge` the plugin check reads. */
interface LocalServerBridge {
  getLocalEnvironmentBootstraps(): ReadonlyArray<{ id: string; httpBaseUrl: string | null }>;
  getLocalEnvironmentBearerToken(): Promise<string>;
}

const { values } = NodeUtil.parseArgs({
  options: { dmg: { type: "string" }, "artifacts-dir": { type: "string" } },
});
if (!values.dmg) throw new Error("Usage: smoke.ts --dmg <dmg> [--artifacts-dir <dir>]");
const artifactsDir = NodePath.resolve(values["artifacts-dir"] ?? "pult-smoke");

const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pult-smoke-"));
const mount = NodePath.join(temp, "dmg");
const t3Home = NodePath.join(temp, "t3");
const userData = NodePath.join(temp, "user-data");
const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));
// Upstream's first launch links `t3` into the user's ~/.local/bin unless it finds this (`DesktopCliCommand.ts`).
NodeFS.writeFileSync(NodePath.join(t3Home, "userdata/cli-command-first-launch"), "");

let step = "mounting the dmg";
let app: NodeChildProcess.ChildProcess | undefined;
let browser: Browser | undefined;
let page: Page | undefined;
let mounted = false;
let appBundle: string | undefined;

// A stray error, or a signal (the app, in a group of its own, gets no Ctrl+C), fails the test, so
// the cleanup below runs. One during the cleanup doesn't stop it, but a stray error still exits 1.
const interrupted = new Promise<never>((_, reject) => {
  process.on("uncaughtException", (error) => {
    console.error(error);
    process.exitCode = 1;
    reject(error);
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => reject(new Error(`Interrupted by ${signal}.`)));
  }
});

async function check(dmg: string): Promise<void> {
  NodeChildProcess.execFileSync("hdiutil", [
    "attach",
    "-nobrowse",
    "-readonly",
    "-mountpoint",
    mount,
    NodePath.resolve(dmg),
  ]);
  mounted = true;
  const bundle = NodeFS.readdirSync(mount).find((name) => name.endsWith(".app"));
  if (bundle === undefined) throw new Error(`No .app in ${dmg}.`);
  appBundle = NodePath.join(mount, bundle);
  const plist = NodePath.join(mount, bundle, "Contents/Info.plist");
  const executable = NodeChildProcess.execFileSync(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleExecutable", plist],
    { encoding: "utf8" },
  ).trim();

  step = "checking the shipped example watcher";
  checkExampleWatcher(NodePath.join(mount, bundle, "Contents/MacOS", executable));

  step = "launching the app";
  app = NodeChildProcess.spawn(
    NodePath.join(mount, bundle, "Contents/MacOS", executable),
    [`--user-data-dir=${userData}`, "--use-mock-keychain", "--remote-debugging-port=0"],
    {
      // The app leads a process group of its own, which the cleanup kills.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      // HOME stays real: the server's providers and the shell environment read it.
      env: {
        ...inheritedEnv(),
        T3CODE_HOME: t3Home,
        T3CODE_TELEMETRY_ENABLED: "false",
        T3CODE_DISABLE_AUTO_UPDATE: "true",
      },
    },
  );
  const endpoint = await devToolsEndpoint(app);
  step = "attaching to the app";
  browser = await chromium.connectOverCDP(endpoint, { timeout: STEP_TIMEOUT_MS });
  step = "waiting for the app's window";
  page = await appWindow(browser);
  step = "waiting for the page to connect to the app's own server";
  await page.locator('html[data-pult-local="connected"]').waitFor({
    state: "attached",
    timeout: STEP_TIMEOUT_MS,
  });
  step = `finding "${THREAD_TITLE}" in the panel`;
  await page
    .locator(".pult-card-title", { hasText: THREAD_TITLE })
    .first()
    .waitFor({ timeout: STEP_TIMEOUT_MS });
  step = "listing the server's plugins";
  const local = await page.evaluate(async () => {
    const bridge = (window as unknown as { desktopBridge: LocalServerBridge }).desktopBridge;
    const primary = bridge.getLocalEnvironmentBootstraps().find((entry) => entry.id === "primary");
    return {
      httpBaseUrl: primary?.httpBaseUrl,
      token: await bridge.getLocalEnvironmentBearerToken(),
    };
  });
  if (!local.httpBaseUrl) throw new Error("The app reports no URL for its own server.");
  const response = await fetch(new URL("/api/plugins", local.httpBaseUrl), {
    headers: { authorization: `Bearer ${local.token}` },
  });
  if (!response.ok) throw new Error(`GET /api/plugins answered ${response.status}.`);
  const plugins = (await response.json()) as ReadonlyArray<{ name: string; status: string }>;
  const pult = plugins.find((plugin) => plugin.name === "pult");
  if (pult?.status !== "loaded") {
    throw new Error(`The server lists the pult plugin as ${JSON.stringify(pult ?? "absent")}.`);
  }
  step = "asking the plugin what it does";
  const about = await fetch(new URL("/api/plugins/pult/about", local.httpBaseUrl), {
    headers: { authorization: `Bearer ${local.token}` },
  });
  if (!about.ok) throw new Error(`GET /api/plugins/pult/about answered ${about.status}.`);
  const { features } = (await about.json()) as { features?: ReadonlyArray<string> };
  if (!features?.includes("stars")) {
    throw new Error(`The pult plugin's about lists ${JSON.stringify(features)}, without stars.`);
  }
}

try {
  await Promise.race([check(values.dmg), interrupted]);
  console.log(
    "Pult smoke test passed: the shipped example watcher passed its check, the server started with its plugin keeping the Stars, the page connected, the thread shows.",
  );
} catch (error) {
  console.error(`Pult smoke test failed while ${step}.`);
  console.error(error instanceof Error ? error.message : error);
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  // Without the app's window, the one that shows instead, such as "could not start".
  const shown = page ?? browser?.contexts()[0]?.pages()[0];
  if (shown !== undefined) {
    const local = await shown
      .locator("html")
      .getAttribute("data-pult-local", { timeout: 10_000 })
      .catch(() => "(unreadable)");
    console.error(`data-pult-local: ${local ?? "(absent)"}`);
    await shown
      .screenshot({ path: NodePath.join(artifactsDir, "window.png"), timeout: 10_000 })
      .catch(() => {});
  }
  const logs = NodePath.join(t3Home, "userdata/logs");
  if (NodeFS.existsSync(logs)) {
    NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
    const serverLog = NodePath.join(logs, "server-child.log");
    if (NodeFS.existsSync(serverLog)) {
      console.error("\nLast server output (server-child.log):");
      console.error(NodeFS.readFileSync(serverLog, "utf8").split("\n").slice(-30).join("\n"));
    }
  }
  process.exitCode = 1;
} finally {
  // No pid: the app never started.
  if (app?.pid !== undefined) {
    if (app.exitCode === null && app.signalCode === null) {
      const exited = new Promise((resolve) => app?.once("exit", resolve));
      // The app quits on SIGTERM as from its menu (`DesktopLifecycle.ts`); a hung one never does.
      app.kill("SIGTERM");
      await Promise.race([
        exited,
        NodeTimersPromises.setTimeout(10_000, undefined, { ref: false }),
      ]);
    }
    // The group the app leads (`detached`), whatever of it is left.
    try {
      process.kill(-app.pid, "SIGKILL");
    } catch {
      // ESRCH: the group is gone already.
    }
  }
  // Launched, the bundle is registered with Launch Services, a newer Pult than the installed one
  // for `pult://` links and `open -a Pult`, and the entry outlives the mount.
  if (appBundle !== undefined) {
    try {
      NodeChildProcess.execFileSync(LSREGISTER, ["-u", appBundle], { stdio: "pipe" });
    } catch {
      console.error(`Pult smoke test could not unregister ${appBundle} from Launch Services.`);
    }
  }
  if (mounted) mounted = !(await detach(mount));
  if (mounted) {
    console.error(`Pult smoke test could not detach ${mount}; detach it, then remove ${temp}.`);
    process.exitCode = 1;
  } else {
    NodeFS.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
}

/**
 * The DevTools address the app prints on stderr. The app's output, private on a Mac in use, is
 * printed only if the launch fails before that, its last 30 lines in the error.
 */
function devToolsEndpoint(child: NodeChildProcess.ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    const output: string[] = [];
    const fail = (reason: string) =>
      reject(new Error([reason, "\nLast app output:", ...output].join("\n")));
    const timer = setTimeout(
      () => fail(`DevTools did not open within ${STEP_TIMEOUT_MS} ms.`),
      STEP_TIMEOUT_MS,
    );
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    // Not `exit`, which can come before the last output; the timer ends the wait if another
    // process holds a pipe open.
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      fail(`The app exited (code ${code}, signal ${signal}) before DevTools opened.`);
    });
    for (const stream of [child.stdout!, child.stderr!]) {
      // By line, since a chunk can end inside the address, and to the end of the run, so that a
      // full pipe never blocks the app.
      NodeReadline.createInterface({ input: stream }).on("line", (line) => {
        output.push(line);
        if (output.length > 30) output.shift();
        if (stream !== child.stderr) return;
        const endpoint = /^DevTools listening on (ws:\/\/\S+)$/.exec(line)?.[1];
        if (endpoint === undefined) return;
        clearTimeout(timer);
        resolve(endpoint);
      });
    }
  });
}

/** The app's window, by its URL; Playwright lists a window only once its first load commits. */
async function appWindow(connected: Browser): Promise<Page> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  for (;;) {
    if (!connected.isConnected()) throw new Error("The app closed its DevTools connection.");
    const pages = connected.contexts().flatMap((context) => context.pages());
    const found = pages.find((candidate) => candidate.url().startsWith(APP_URL));
    if (found !== undefined) return found;
    if (Date.now() > deadline) {
      const urls = pages.map((candidate) => candidate.url().slice(0, 80));
      throw new Error(`No window at ${APP_URL}; the app's windows: ${JSON.stringify(urls)}.`);
    }
    await NodeTimersPromises.setTimeout(250);
  }
}

/**
 * The watcher check of the example the app ships, as `pult_watcher_check` runs it
 * (`plugins/pult/src/watchers/check.ts`), the paths of the packed server's
 * (`plugins/pult/src/watchers/toolchain.ts`): a copy of the example, made by the app's Electron as
 * Node, which reads its `app.asar`, checked by the child it ships.
 */
function checkExampleWatcher(executable: string): void {
  const dist = NodePath.join(executable, "../../Resources/app.asar/apps/server/dist");
  const scratch = NodePath.join(temp, "watcher-check");
  const copy = NodePath.join(scratch, "watcher");
  const result = NodePath.join(scratch, "result.json");
  NodeFS.mkdirSync(scratch);
  const asNode = (args: string[]) =>
    NodeChildProcess.execFileSync(executable, args, {
      env: { ...inheritedEnv(), ELECTRON_RUN_AS_NODE: "1" },
      encoding: "utf8",
      timeout: WATCHER_CHECK_TIMEOUT_MS,
    });
  // A watcher's files are read as modules, as the check's copy says.
  asNode([
    "--input-type=module",
    "--eval",
    [
      'import * as fs from "node:fs";',
      "const [from, to] = process.argv.slice(1);",
      "fs.mkdirSync(to);",
      `fs.writeFileSync(to + "/package.json", '{ "type": "module" }\\n');`,
      'for (const name of fs.readdirSync(from)) fs.writeFileSync(to + "/" + name, fs.readFileSync(from + "/" + name));',
    ].join("\n"),
    NodePath.join(dist, "watcher/guide/report-back.watcher"),
    copy,
  ]);
  const output = asNode([
    NodePath.join(dist, "watcherCheck.mjs"),
    copy,
    // The example has no lib/ beside it, so its entry is at the copy's top (versions.ts, layoutOf).
    "main.ts",
    NodePath.join(dist, "watcher/package/index.ts"),
    NodePath.join(dist, "watcher/effect"),
    NodePath.join(dist, "watcher/lib"),
    result,
  ]);
  const { diagnostics, tests } = JSON.parse(NodeFS.readFileSync(result, "utf8")) as {
    diagnostics: string;
    tests: ReadonlyArray<{
      file: string;
      name: string | null;
      passed: boolean;
      error: string | null;
    }> | null;
  };
  if (diagnostics !== "")
    throw new Error(`The shipped example does not typecheck:\n${diagnostics}`);
  const failed = (tests ?? []).filter((test) => !test.passed);
  if (tests === null || tests.length === 0 || failed.length > 0)
    throw new Error(
      `The shipped example's tests did not pass: ${JSON.stringify(failed.length > 0 ? failed : tests)}\n${output}`,
    );
}

/** The runner's environment without the settings of a Pult or T3 Code it may run under, or Node's options. */
function inheritedEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(T3CODE_|VITE_|PULT_|ELECTRON_|NODE_OPTIONS$)/.test(name),
    ),
  );
}

/** Detaches the dmg, retrying while the app's last files close; whether it is gone. */
async function detach(mountPoint: string): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      NodeChildProcess.execFileSync("hdiutil", ["detach", mountPoint, "-force"], { stdio: "pipe" });
      return true;
    } catch {
      await NodeTimersPromises.setTimeout(2_000);
    }
  }
  return false;
}
