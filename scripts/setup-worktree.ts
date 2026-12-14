// oxlint-disable effecttsgo/node-builtin-import -- runs before `vp i`, so only Node built-ins exist.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const ENV_FILES = [".env", NodePath.join("infra", "relay", ".env")];

const worktree = NodePath.dirname(import.meta.dirname);

// T3 runs setup in the background, so agents can start before it ends.
// `setup-running` holds this PID until setup ends with `setup-done` or
// `setup-failed`, so agents wait instead of racing it with their own `vp i`.
const markerDir = NodePath.join(worktree, ".t3");
const runningMarker = NodePath.join(markerDir, "setup-running");
const doneMarker = NodePath.join(markerDir, "setup-done");
const failedMarker = NodePath.join(markerDir, "setup-failed");
NodeFS.rmSync(doneMarker, { force: true });
NodeFS.rmSync(failedMarker, { force: true });
NodeFS.mkdirSync(markerDir, { recursive: true });
NodeFS.writeFileSync(runningMarker, `${process.pid}\n`);
let failureDetail = "";
process.on("uncaughtExceptionMonitor", (error) => {
  failureDetail = error.stack ?? String(error);
});
process.on("exit", (code) => {
  if (code === 0) NodeFS.writeFileSync(doneMarker, "");
  else NodeFS.writeFileSync(failedMarker, `Setup exited with code ${code}.\n${failureDetail}\n`);
  NodeFS.rmSync(runningMarker, { force: true });
});
// A cancelled setup must still leave a marker, or agents would wait forever.
// During install, the signal goes on to the installer and setup exits when the
// install output closes. Any child the shell leaves behind holds that output
// open, so no marker appears while `vp i` can still write node_modules.
let cancelSignal: NodeJS.Signals | undefined;
let activeInstall: NodeChildProcess.ChildProcess | undefined;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    cancelSignal = signal;
    if (activeInstall) activeInstall.kill(signal);
    else process.exit(1);
  });
}

// Pult: run by hand in a worktree, the main checkout is the one owning git's common dir.
const projectRoot = process.env.T3CODE_PROJECT_ROOT || mainCheckoutFromGit();

function mainCheckoutFromGit(): string {
  const [topLevel, commonDir] = NodeChildProcess.execFileSync(
    "git",
    ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
    { cwd: worktree, encoding: "utf8" },
  )
    .trim()
    .split("\n");
  // A submodule, a bare clone's worktree or a checkout nested in another repository would
  // name the wrong main checkout; nobody runs setup there yet.
  if (topLevel !== NodeFS.realpathSync(worktree) || NodePath.basename(commonDir!) !== ".git") {
    throw new Error(
      `Cannot tell the main checkout of ${worktree} from git (top level ${topLevel}, common dir ${commonDir}). Set T3CODE_PROJECT_ROOT.`,
    );
  }
  return NodePath.dirname(commonDir!);
}

// Use the shell for Windows vp shims. Unattended installs need pnpm's confirmation
// flag and closed stdin so other prompts fail. A stale lockfile must fail, not be rewritten.
// Pipe output so the failure marker can keep its tail.
const install = NodeChildProcess.spawn("vp i --frozen-lockfile -- --yes", {
  cwd: worktree,
  shell: true,
  stdio: ["ignore", "pipe", "pipe"],
});
activeInstall = install;
let installOutput = "";
for (const [source, target] of [
  [install.stdout, process.stdout],
  [install.stderr, process.stderr],
] as const) {
  source.setEncoding("utf8");
  source.on("data", (chunk: string) => {
    target.write(chunk);
    installOutput = (installOutput + chunk).slice(-8_000);
  });
}
const installStatus = await new Promise<number | null>((resolve) => install.on("close", resolve));
activeInstall = undefined;
if (installStatus !== 0 || cancelSignal) {
  failureDetail = cancelSignal
    ? `Cancelled by ${cancelSignal}.`
    : installOutput.trimEnd().split("\n").slice(-30).join("\n");
  process.exit(installStatus || 1);
}

// pnpm cannot clone or hardlink across filesystems, so a store on another
// device silently turns every worktree install into a full copy.
const storeDir: unknown = JSON.parse(
  NodeFS.readFileSync(NodePath.join(worktree, "node_modules", ".modules.yaml"), "utf8"),
).storeDir;
if (
  typeof storeDir === "string" &&
  NodeFS.statSync(storeDir).dev !== NodeFS.statSync(NodePath.join(worktree, "node_modules")).dev
) {
  process.stderr.write(
    [
      "",
      "WARNING: the pnpm store is on a different filesystem than this worktree.",
      `  store:    ${storeDir}`,
      `  worktree: ${worktree}`,
      "pnpm cannot hardlink or clone across filesystems, so it copied every package into node_modules.",
      "Fix: put the store on the worktree's filesystem, for example:",
      `  pnpm config set store-dir ${JSON.stringify(NodePath.join(NodePath.dirname(worktree), ".pnpm-store"))} --global`,
      "",
      "",
    ].join("\n"),
  );
}

// Worktrees link main-checkout env files; replace only symlinks so real files always survive.
for (const file of ENV_FILES) {
  const source = NodePath.join(projectRoot, file);
  const sourceStat = NodeFS.lstatSync(source, { throwIfNoEntry: false });
  if (!sourceStat) continue;
  if (!sourceStat.isFile()) {
    process.stderr.write(`Skipping ${file}: ${source} is not a regular file.\n`);
    continue;
  }
  const target = NodePath.join(worktree, file);
  const existing = NodeFS.lstatSync(target, { throwIfNoEntry: false });
  if (existing && !existing.isSymbolicLink()) continue;
  if (existing) NodeFS.rmSync(target);
  NodeFS.symlinkSync(source, target);
}

// `.claude/skills` links upstream's skills for Claude Code. monore holds no symlinks, so
// the link is kept out of the tree and made here; anything else at its path is a surprise.
const skillsLink = NodePath.join(worktree, ".claude", "skills");
const skillsTarget = NodePath.join("..", ".agents", "skills");
const skillsExisting = NodeFS.lstatSync(skillsLink, { throwIfNoEntry: false });
if (!skillsExisting) {
  NodeFS.mkdirSync(NodePath.dirname(skillsLink), { recursive: true });
  NodeFS.symlinkSync(skillsTarget, skillsLink);
} else if (!skillsExisting.isSymbolicLink() || NodeFS.readlinkSync(skillsLink) !== skillsTarget) {
  throw new Error(`${skillsLink} exists and is not a link to ${skillsTarget}.`);
}

// The mobile speech module's link to the engine it shares with desktop, kept out of the
// tree for the same reason.
const speechLink = NodePath.join(
  worktree,
  "apps/mobile/modules/t3-voice-transcription/ios/AppleSpeechEngine.swift",
);
const speechTarget = NodePath.join("../../../../../native/apple-speech/AppleSpeechEngine.swift");
const speechExisting = NodeFS.lstatSync(speechLink, { throwIfNoEntry: false });
if (!speechExisting) {
  NodeFS.symlinkSync(speechTarget, speechLink);
} else if (!speechExisting.isSymbolicLink() || NodeFS.readlinkSync(speechLink) !== speechTarget) {
  throw new Error(`${speechLink} exists and is not a link to ${speechTarget}.`);
}
