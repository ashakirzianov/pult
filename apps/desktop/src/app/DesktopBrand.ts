/**
 * The names and defaults a desktop build ships under, T3 Code's by default.
 * `T3CODE_DESKTOP_BRAND` names a module exporting a `DesktopBrandOverride`
 * (`scripts/lib/desktop-brand.ts`), baked in as `__T3CODE_DESKTOP_BRAND__`.
 */
import type { ServerBrandOverride } from "@t3tools/shared/serverBrand";

interface PerMode<T> {
  readonly production: T;
  readonly development: T;
}

/** An icon's sources, relative to the repository's root. */
export interface DesktopIconSources {
  /** macOS's 1024 px PNG, its margin drawn in. */
  readonly macPng: string;
  /** The 1024 px PNG for Linux and Windows' window. */
  readonly universalPng: string;
  readonly windowsIco: string;
}

export interface DesktopBrand {
  /** The app's name before its stage label: "T3 Code" in "T3 Code (Beta)". */
  readonly baseName: PerMode<string>;
  /** The production app's name carries its stage label ("Beta", "Nightly"); development's always does. */
  readonly productionStageLabel: boolean;
  /** The packaged app's icons (a nightly build takes `nightly`), and a source-tree run's dock and window icon. */
  readonly icons: PerMode<DesktopIconSources> & { readonly nightly: DesktopIconSources };
  /** The renderer's privileged scheme, its origin `<scheme>://app`, and the OS URL handler's. */
  readonly scheme: PerMode<string>;
  /** `userData` under the OS app-data directory, and a legacy profile to adopt (`null`: none). */
  readonly userData: PerMode<{ readonly current: string; readonly legacy: string | null }>;
  readonly appUserModelId: PerMode<string>;
  readonly linuxDesktopEntryName: PerMode<string>;
  /** Profiles whose v1 local storage the app imports once. */
  readonly legacyLocalStorageProfiles: ReadonlyArray<string>;
  /** The packaged renderer's assets, relative to the app's root; `null` is the server's web client. */
  readonly rendererAssetsDir: string | null;
  /**
   * The wordmark of the web client the server ships, an SVG relative to the
   * repository's root; `null` keeps T3 Code's.
   */
  readonly webWordmark: string | null;
  /** The renderer needs `'unsafe-eval'` in its script sources. */
  readonly rendererAllowsEval: boolean;
  /**
   * The renderer hosts VS Code's webviews (Pult's workbench): its schemes may
   * register service workers, and its script and style sources take the
   * webviews' resource host, whose requests the webview's worker answers.
   */
  readonly rendererHostsWebviews: boolean;
  /** `T3CODE_TELEMETRY_ENABLED` for the supervised server when the environment sets none; `null` leaves the server's default. */
  readonly serverTelemetryDefault: boolean | null;
  /**
   * The supervised server installs the app's updates itself while it and the
   * host rest (`T3CODE_DESKTOP_INSTALL_UPDATES_AT_REST`, unless the environment sets it).
   */
  readonly serverInstallUpdatesAtRest: boolean;
  /**
   * Chromium's intensive wake-up throttling of a page hidden five minutes,
   * its chained timers woken once a minute. Off, they wake once a second, as
   * a hidden page's always do: a page hosting the agents' browsers must
   * attach an agent's new tab within the server's ten seconds while hidden.
   */
  readonly intensiveWakeUpThrottling: boolean;
  /** The package's bundle id (`appId`) and its name; `null` keeps `apps/desktop/package.json`'s. */
  readonly appId: string;
  readonly productName: string | null;
  /** The packaged `package.json`'s name, Electron's default app name, which names its Keychain item. */
  readonly packageName: string;
  /**
   * What the About panel calls the compiled bundles' version when the packaged
   * app carries a version of its own (the artifact script's `--app-version`):
   * "fork of T3 Code" in "Version 0.0.1 (fork of T3 Code 0.1.7, <commit>)". `null` shows the
   * commit alone.
   */
  readonly bundleVersionName: string | null;
  /**
   * The packaged `package.json`'s description, homepage and author, who the bundle's
   * copyright names; `null` keeps the artifact script's.
   */
  readonly packageMetadata: {
    readonly description: string;
    readonly homepage: string;
    readonly author: string;
  } | null;
  /**
   * The dmg window's background, an SVG of 640 by 432 relative to the repository's root;
   * `null` is the desktop's own (`resources/dmg`), one for each channel.
   */
  readonly dmgBackground: string | null;
  /**
   * The releases page startup recovery opens, and what precedes a version in
   * a release's tag: a version's page is `<page>/tag/<tagPrefix><version>`.
   */
  readonly releases: { readonly page: string; readonly tagPrefix: string };
  /** The brand of the server the build bundles (`packages/shared/src/serverBrand.ts`); `null` is T3 Code's. */
  readonly server: ServerBrandOverride | null;
  /**
   * Renames upstream's text as it is built (`scripts/lib/upstream-text.ts`): "T3 Code" to
   * `baseName.production` and "T3 Connect" to `connectName`, except the texts that `kept`, a module
   * relative to the repository's root, exports. Without it the text is upstream's.
   */
  readonly upstreamText?: { readonly connectName: string; readonly kept: string };
  /**
   * The web client's line about data and the page it links, in place of upstream's notices about
   * usage data and T3's privacy policy (`apps/web/src/branding.logic.ts`). Without it they are upstream's.
   */
  readonly dataNotice?: {
    readonly welcome: string;
    readonly title: string;
    readonly description: string;
    readonly action: string;
    readonly url: string;
  };
}

export type DesktopBrandOverride = Partial<DesktopBrand>;

export const T3CODE_DESKTOP_BRAND: DesktopBrand = {
  baseName: { production: "T3 Code", development: "T3 Code" },
  productionStageLabel: true,
  icons: {
    production: {
      macPng: "assets/prod/black-macos-1024.png",
      universalPng: "assets/prod/black-universal-1024.png",
      windowsIco: "assets/prod/t3-black-windows.ico",
    },
    nightly: {
      macPng: "assets/nightly/nightly-macos-1024.png",
      universalPng: "assets/nightly/nightly-universal-1024.png",
      windowsIco: "assets/nightly/nightly-windows.ico",
    },
    development: {
      macPng: "assets/dev/blueprint-macos-1024.png",
      universalPng: "assets/dev/blueprint-universal-1024.png",
      windowsIco: "assets/dev/blueprint-windows.ico",
    },
  },
  scheme: { production: "t3code", development: "t3code-dev" },
  userData: {
    production: { current: "t3code-v2", legacy: "T3 Code (Alpha)" },
    development: { current: "t3code-dev", legacy: "T3 Code (Dev)" },
  },
  appUserModelId: { production: "com.t3tools.t3code", development: "com.t3tools.t3code.dev" },
  linuxDesktopEntryName: {
    production: "com.t3tools.T3Code.desktop",
    development: "com.t3tools.T3Code.Development.desktop",
  },
  legacyLocalStorageProfiles: ["T3 Code (Alpha)", "t3code"],
  rendererAssetsDir: null,
  webWordmark: null,
  rendererAllowsEval: false,
  rendererHostsWebviews: false,
  serverTelemetryDefault: null,
  serverInstallUpdatesAtRest: false,
  intensiveWakeUpThrottling: true,
  appId: "com.t3tools.t3code",
  productName: null,
  packageName: "t3code",
  bundleVersionName: null,
  packageMetadata: null,
  dmgBackground: null,
  releases: { page: "https://github.com/pingdotgg/t3code/releases", tagPrefix: "v" },
  server: null,
};

export const brandFor = <T>(value: PerMode<T>, isDevelopment: boolean): T =>
  isDevelopment ? value.development : value.production;

declare const __T3CODE_DESKTOP_BRAND__: DesktopBrandOverride | null | undefined;

export const desktopBrand: DesktopBrand = {
  ...T3CODE_DESKTOP_BRAND,
  ...(typeof __T3CODE_DESKTOP_BRAND__ === "object" ? __T3CODE_DESKTOP_BRAND__ : null),
};

/**
 * The `--disable-features` value a brand needs, `current` (the switch's value
 * so far, Chromium keeping only the last one) with the brand's features
 * added; null when the brand adds none.
 */
export function brandDisabledFeatures(
  current: string | null,
  brand: DesktopBrand = desktopBrand,
): string | null {
  if (brand.intensiveWakeUpThrottling) return null;
  const features = (current ?? "").split(",").filter((feature) => feature.trim() !== "");
  if (features.includes("IntensiveWakeUpThrottling")) return null;
  return [...features, "IntensiveWakeUpThrottling"].join(",");
}

/**
 * The About panel's version, shown after the app's own: the build's commit,
 * led by the compiled bundles' version, under the brand's name for it, when
 * the app's version differs from theirs.
 */
export function brandAboutVersion(
  input: {
    readonly appVersion: string;
    readonly bundleVersion: string | null;
    readonly commitHash: string;
  },
  brand: DesktopBrand = desktopBrand,
): string {
  const { appVersion, bundleVersion, commitHash } = input;
  if (brand.bundleVersionName === null || bundleVersion === null || bundleVersion === appVersion)
    return commitHash;
  return `${brand.bundleVersionName} ${bundleVersion}, ${commitHash}`;
}

/** A text of upstream's that names only this app, under the brand's name. */
export function brandText(text: string, brand: DesktopBrand = desktopBrand): string {
  return text.replaceAll(T3CODE_DESKTOP_BRAND.baseName.production, brand.baseName.production);
}

/** The page of the brand's release of `version`. */
export function brandReleaseUrl(version: string, brand: DesktopBrand = desktopBrand): string {
  return `${brand.releases.page}/tag/${brand.releases.tagPrefix}${version}`;
}

/** What the app's own session of its local server is called among that server's clients. */
export function brandClientLabel(brand: DesktopBrand = desktopBrand): string {
  return `${brand.baseName.production} Desktop`;
}

/**
 * What a brand changes in the environment the supervised server inherits:
 * its telemetry default, whether it installs updates at rest, and the brand's
 * renderer origins among the origins a development server allows, since the
 * server names only T3 Code's.
 */
export function brandServerEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  brand: DesktopBrand = desktopBrand,
): Record<string, string> {
  const patch: Record<string, string> = {};
  if (brand.serverTelemetryDefault !== null && env.T3CODE_TELEMETRY_ENABLED === undefined)
    patch.T3CODE_TELEMETRY_ENABLED = String(brand.serverTelemetryDefault);
  if (brand.serverInstallUpdatesAtRest && env.T3CODE_DESKTOP_INSTALL_UPDATES_AT_REST === undefined)
    patch.T3CODE_DESKTOP_INSTALL_UPDATES_AT_REST = "true";
  const t3codeSchemes: ReadonlyArray<string> = Object.values(T3CODE_DESKTOP_BRAND.scheme);
  const origins = [brand.scheme.production, brand.scheme.development]
    .filter((scheme) => !t3codeSchemes.includes(scheme))
    .map((scheme) => `${scheme}://app`);
  if (origins.length > 0)
    patch.T3CODE_DEV_ALLOWED_ORIGINS = [env.T3CODE_DEV_ALLOWED_ORIGINS, ...origins]
      .filter((entry) => entry !== undefined && entry.trim() !== "")
      .join(",");
  return patch;
}
