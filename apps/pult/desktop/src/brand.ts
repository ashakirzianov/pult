/**
 * Pult's brand for upstream's desktop app (`apps/desktop`, its
 * `src/app/DesktopBrand.ts`): the names Pult.app ships under, from
 * `src/identity.ts`, and its renderer, the shell's built page. A build of
 * upstream's desktop takes it with `T3CODE_DESKTOP_BRAND=apps/pult/desktop/src/brand.ts`
 * (`scripts/upstream-dev.ts`, `scripts/package.ts`). Plain data, loaded by
 * Node at build time.
 *
 * Development runs as "Pult Host (Dev)", `pult-host-dev`, so it shares no
 * profile, Keychain item or scheme with T3 Code, an installed Pult or the
 * thin wrapper's "Pult (Dev)" (`pult-dev`).
 */
import type {
  DesktopBrandOverride,
  DesktopIconSources,
} from "../../../desktop/src/app/DesktopBrand.ts";
import {
  APP_BASE_NAME,
  APP_BUNDLE_ID,
  APP_SCHEME,
  SERVER_COMMIT_EMAIL,
  SERVER_SLUG,
} from "../../src/identity.ts";

const DEV = "pult-host-dev";

/**
 * Pult.app's update feed, the GitHub releases a `pnpm desktop:package --feed`
 * build names (`scripts/package.ts`); never upstream's, whose next update would
 * replace Pult with T3 Code (`pult/decisions`, `update-feed`).
 */
export const UPDATE_FEED_REPOSITORY = "ashakirzianov/pult";

const icons = (variant: "prod" | "dev"): DesktopIconSources => ({
  macPng: `apps/pult/assets/pult/${variant}/macos-1024.png`,
  universalPng: `apps/pult/assets/pult/${variant}/universal-1024.png`,
  windowsIco: `apps/pult/assets/pult/${variant}/windows.ico`,
});

const brand: DesktopBrandOverride = {
  baseName: { production: APP_BASE_NAME, development: `${APP_BASE_NAME} Host` },
  // "Pult", not "Pult (Beta)"; development stays "Pult Host (Dev)".
  productionStageLabel: false,
  // How they are rendered is in `assets/pult/README.md`; nightly builds are not Pult's.
  icons: {
    production: icons("prod"),
    nightly: icons("prod"),
    development: icons("dev"),
  },
  scheme: { production: APP_SCHEME, development: DEV },
  userData: {
    production: { current: "pult", legacy: null },
    development: { current: DEV, legacy: null },
  },
  appUserModelId: { production: APP_BUNDLE_ID, development: `${APP_BUNDLE_ID}.host-dev` },
  linuxDesktopEntryName: {
    production: `${APP_BUNDLE_ID}.desktop`,
    development: `${APP_BUNDLE_ID}.host-dev.desktop`,
  },
  // No T3 Code profile is Pult's to import.
  legacyLocalStorageProfiles: [],
  rendererAssetsDir: "apps/pult/dist",
  webWordmark: "apps/pult/assets/pult/logo-color.svg",
  // The workbench's extension host loads extensions with `new Function`.
  rendererAllowsEval: true,
  // The workbench's webviews (the Markdown preview's) answer their resources from a service worker
  // (`pult/decisions`, `webview-hosting`).
  rendererHostsWebviews: true,
  // The server's own brand sends no analytics; this also turns its relay tracing off by default.
  serverTelemetryDefault: false,
  // Pult.app installs its updates without asking while the fleet and the host rest; a quit only
  // quits, as upstream's, and a waiting download installs at the next rest or on Restart to Update
  // (`pult/decisions`, `install-at-rest`).
  serverInstallUpdatesAtRest: true,
  // The page hosts the agents' browsers (`view/browserHost.tsx`), and the server waits ten seconds
  // for it to attach an agent's new tab: a page hidden five minutes, its timers woken once a
  // minute, missed it and left the tab headless (`pult/decisions`, `hidden-page-timers`).
  intensiveWakeUpThrottling: false,
  appId: APP_BUNDLE_ID,
  productName: APP_BASE_NAME,
  packageName: "pult",
  // Pult.app's version is its own line, its server and bundles upstream's
  // (`pult/decisions`, `release-stream`): About reads
  // "Version 0.0.1 (unofficial fork of T3 Code 0.1.7, <commit>)".
  bundleVersionName: "unofficial fork of T3 Code",
  // The author is no person, and the bundle's copyright reads "Copyright © <year> Pult".
  packageMetadata: {
    description:
      "Pult is a desktop app for coding agents. It is an unofficial fork of T3 Code, not affiliated with, endorsed by, or maintained by T3 Tools, Inc.",
    homepage: `https://github.com/${UPDATE_FEED_REPOSITORY}`,
    author: APP_BASE_NAME,
  },
  dmgBackground: "apps/pult/assets/pult/dmg-background.svg",
  // Startup recovery's Reinstall and releases buttons open Pult's releases, tagged
  // `pult-v<version>` (`.github/workflows/pult-release.yml`), never upstream's.
  releases: {
    page: `https://github.com/${UPDATE_FEED_REPOSITORY}/releases`,
    tagPrefix: "pult-v",
  },
  // What the bundled server sends to others; wire identifiers stay upstream's
  // (`pult/decisions`, `identity-seam`).
  server: {
    name: APP_BASE_NAME,
    slug: SERVER_SLUG,
    homepage: `https://github.com/${UPDATE_FEED_REPOSITORY}`,
    checkpointEmail: SERVER_COMMIT_EMAIL,
    stackRebaseEmail: SERVER_COMMIT_EMAIL,
    // No analytics or agent feedback, however the server is started; triage stays on the machine,
    // `t3 update` refuses, and a T3 Connect link stored in the home is left unused (`t3-services`).
    analytics: null,
    t3Repository: false,
    t3Connect: false,
  },
  // The served web client's line about data, Anton's words, linking `PRIVACY.md` (`data-notice`).
  dataNotice: {
    welcome: "Pult collects no usage data. What it sends, and to whom:",
    title: "Pult and your data",
    description: "What Pult sends from your computer, and to whom.",
    action: "View",
    url: `https://github.com/${UPDATE_FEED_REPOSITORY}/blob/main/PRIVACY.md`,
  },
  // Pult offers no T3 Connect, so its name is neutral (`upstream-text-renamed-at-build`).
  upstreamText: {
    connectName: "Hosted Connect",
    kept: "apps/pult/desktop/src/keptTexts.ts",
  },
};

export default brand;
