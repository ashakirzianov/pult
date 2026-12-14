// oxlint-disable effecttsgo/node-builtin-import -- electron-updater runs outside Effect, on Node's own modules.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { AppAdapter } from "electron-updater/out/AppAdapter.js";
import { AppUpdater } from "electron-updater/out/AppUpdater.js";
import { GitHubProvider } from "electron-updater/out/providers/GitHubProvider.js";
import { describe, expect, it } from "vite-plus/test";

type ProviderArgs = ConstructorParameters<typeof GitHubProvider>;

// electron-updater's own dependency, which apps/desktop does not declare.
const semver = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("electron-updater"),
)("semver") as { parse: (version: string) => ProviderArgs[1]["currentVersion"] };

const REPO = "/pingdotgg/t3code";
const nightly = (build: number) => `v0.1.10-nightly.20261112.${build}`;

const atomFeed = (tags: ReadonlyArray<string>) =>
  `<feed xmlns="http://www.w3.org/2005/Atom">${tags
    .map(
      (tag) =>
        `<entry><link rel="alternate" type="text/html" href="https://github.com${REPO}/releases/tag/${tag}"/><title>${tag}</title><content type="html">${tag} feed notes</content></entry>`,
    )
    .join("")}</feed>`;

/**
 * The release a nightly install on 4580 is offered when GitHub serves this feed, this `update-feed`
 * pointer, and this newest nightly from the REST API scan.
 */
const offeredRelease = async (
  feedTags: ReadonlyArray<string>,
  pointerTag: string | undefined,
  listedTag?: string | Error,
  manifestError?: Error,
) => {
  let apiScans = 0;
  const request = async ({ path = "" }: { readonly path?: string | null }) => {
    if (path === `${REPO}/releases.atom`) return atomFeed(feedTags);
    if (path === `${REPO}/releases/download/update-feed/nightly.json`) {
      if (pointerTag === undefined) throw new Error("404");
      return JSON.stringify({ tag_name: pointerTag, name: pointerTag, body: "pointer notes" });
    }
    const manifest = /\/releases\/download\/v([^/]+)\/nightly\.yml$/.exec(path ?? "");
    if (manifest && manifestError) throw manifestError;
    if (manifest) return `version: ${manifest[1]}\npath: T3-Code.exe\nsha512: abc\n`;
    apiScans += 1;
    if (listedTag instanceof Error) throw listedTag;
    return JSON.stringify(listedTag ? [{ tag_name: listedTag, body: "API notes" }] : []);
  };
  const provider = new GitHubProvider(
    { provider: "github", owner: "pingdotgg", repo: "t3code" },
    // Only the four fields the provider reads; a real AppUpdater needs Electron.
    {
      allowPrerelease: true,
      channel: "nightly",
      currentVersion: semver.parse("0.1.10-nightly.20261112.4580"),
      fullChangelog: true,
    } as ProviderArgs[1],
    {
      isUseMultipleRangeRequest: false,
      platform: "win32",
      executor: { request },
    } as ProviderArgs[2],
  );
  const { tag, releaseNotes } = await provider.getLatestVersion();
  return { tag, releaseNotes, apiScans };
};

// What filled releases.atom on 2026-11-12: ten tags, none of them a nightly.
const crowdedFeed = Array.from({ length: 10 }, (_, i) => `v0.1.10-preview.20261112.${4550 + i}`);

describe("GitHubProvider nightly lookup", () => {
  it.each([
    ["other tags fill the feed", crowdedFeed],
    ["the feed's first nightly is an older one", [nightly(4603)]],
  ])("finds the newest nightly at the fixed pointer when %s", async (_case, feedTags) => {
    expect(await offeredRelease(feedTags, nightly(4606))).toEqual({
      tag: nightly(4606),
      releaseNotes: "pointer notes",
      apiScans: 0,
    });
  });

  it("still scans the API when the feed has no nightly and the pointer offers nothing new", async () => {
    expect(await offeredRelease(crowdedFeed, nightly(4580), nightly(4606))).toEqual({
      tag: nightly(4606),
      releaseNotes: "API notes",
      apiScans: 1,
    });
  });

  it.each([
    ["the feed is newer than the pointer", nightly(4603)],
    ["there is no pointer", undefined],
  ])("keeps the feed's nightly when %s", async (_case, pointerTag) => {
    expect(await offeredRelease([nightly(4606)], pointerTag)).toEqual({
      tag: nightly(4606),
      releaseNotes: [{ version: nightly(4606).slice(1), note: `${nightly(4606)} feed notes` }],
      apiScans: 0,
    });
  });

  it("reports why the nightly manifest failed instead of a missing latest manifest", async () => {
    const timeout = new Error("net::ERR_TIMED_OUT");
    await expect(offeredRelease([nightly(4606)], undefined, undefined, timeout)).rejects.toBe(
      timeout,
    );
  });
});

// Pult: its electron-updater patch drops the installation ID from update checks (`data-notice`).
describe("AppUpdater update check", () => {
  it("sends no installation ID, and keeps none for a release without a staged rollout", async () => {
    const userData = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "updater-id-"));
    const sent: Array<Record<string, unknown>> = [];
    const request = async ({ path = "", headers }: RecordedRequest) => {
      sent.push({ ...headers });
      if (path === `${REPO}/releases.atom`) return atomFeed(["v1.0.1"]);
      if (path === `${REPO}/releases/latest`) return JSON.stringify({ tag_name: "v1.0.1" });
      if (path?.endsWith(".yml")) return "version: 1.0.1\npath: T3-Code.zip\nsha512: abc\n";
      throw new Error(`unexpected request: ${path}`);
    };
    const app: AppAdapter = {
      version: "1.0.0",
      name: "T3 Code",
      isPackaged: true,
      appUpdateConfigPath: NodePath.join(userData, "app-update.yml"),
      userDataPath: userData,
      baseCachePath: userData,
      whenReady: async () => undefined,
      relaunch: () => undefined,
      quit: () => undefined,
      onQuit: () => undefined,
    };
    const updater = new CheckOnlyUpdater(app, request);
    updater.autoDownload = false;
    updater.logger = null;
    updater.setFeedURL({ provider: "github", owner: "pingdotgg", repo: "t3code" });

    try {
      const result = await updater.checkForUpdates();

      expect(result?.isUpdateAvailable).toBe(true);
      expect(sent.length).toBeGreaterThan(0);
      for (const headers of sent) {
        expect(Object.keys(headers).map((name) => name.toLowerCase())).not.toContain(
          "x-user-staging-id",
        );
      }
      expect(NodeFS.readdirSync(userData)).not.toContain(".updaterId");
    } finally {
      NodeFS.rmSync(userData, { recursive: true, force: true });
    }
  });
});

interface RecordedRequest {
  readonly path?: string | null;
  readonly headers?: Record<string, unknown> | null;
}

/** An updater with no Electron behind it, whose requests go to `request`; it never downloads or installs. */
class CheckOnlyUpdater extends AppUpdater {
  constructor(app: AppAdapter, request: (options: RecordedRequest) => Promise<string>) {
    super(null, app);
    // The executor the providers send through, which electron-updater's typings leave out.
    Object.assign(this, { httpExecutor: { request } });
  }
  protected doDownloadUpdate(): Promise<Array<string>> {
    throw new Error("not downloaded in this test");
  }
  quitAndInstall(): void {
    throw new Error("not installed in this test");
  }
}
