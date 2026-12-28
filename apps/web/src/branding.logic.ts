const NIGHTLY_SERVER_VERSION_PATTERN = /^[^-+]+-(?:nightly|preview)\.\d{8}\.\d+$/;

export function formatAppDisplayName(input: {
  readonly baseName: string;
  readonly stageLabel: string;
}): string {
  if (input.stageLabel.trim().toLowerCase() === "latest") {
    return input.baseName;
  }

  return `${input.baseName} (${input.stageLabel})`;
}

export function resolveHostedAppChannelLabel(channel: string | null | undefined): string | null {
  const normalized = channel?.trim().toLowerCase();
  // oxlint-disable-next-line t3code/no-untranslated-copy -- release channel name, part of the product name
  return normalized === "nightly" ? "Nightly" : normalized === "latest" ? "Latest" : null;
}

/** Pult: a brand's own line about data, and the page it links (`DesktopBrand.dataNotice`). */
export interface DataNotice {
  /** The welcome page's line, before the link. */
  readonly welcome: string;
  /** The link's text, and the title of its row under Settings, Legal. */
  readonly title: string;
  /** The row's description. */
  readonly description: string;
  /** The row's button. */
  readonly action: string;
  readonly url: string;
}

/** Pult: what the web build takes from its brand (`apps/desktop/src/app/DesktopBrand.ts`). */
export interface WebBrand {
  readonly baseName: string;
  readonly productionStageLabel: boolean;
  /** The wordmark's image URL; `null` draws T3 Code's. */
  readonly wordmarkUrl: string | null;
  /** Offers what works in T3 Code's repository: `npx t3 triage`, its issue form, its star prompt. */
  readonly t3Repository: boolean;
  /** Shown in place of the notices about usage data and T3's privacy policy; `null` shows those. */
  readonly dataNotice: DataNotice | null;
  /** Hides the Agent feedback setting, for a server that has nowhere to send it. */
  readonly hidesAgentFeedback: boolean;
  /** Hides the telemetry setting, and keeps analytics out of every connection's address. */
  readonly hidesTelemetry: boolean;
  /** Hides Wrapped, which draws T3 Code's wordmark and compares with T3 Code's users. */
  readonly hidesWrapped: boolean;
  /**
   * Its build renames upstream's text, so a peer link may carry either name. Pult's page, which
   * always renames, leaves it false: it mounts none of the texts that read it.
   */
  readonly renamesUpstreamText: boolean;
}

/**
 * Stage label of a web build. vite.config.ts stamps it into index.html's title too.
 * Pult: a brand without a production label is on "Latest", which a name leaves out.
 */
export function resolveWebAppStageLabel(input: {
  readonly hostedAppChannel: string | null | undefined;
  readonly development: boolean;
  readonly productionStageLabel: boolean;
}): string {
  const productionLabel = input.productionStageLabel ? "Beta" : "Latest";
  return (
    resolveHostedAppChannelLabel(input.hostedAppChannel) ??
    // oxlint-disable-next-line t3code/no-untranslated-copy -- release channel name, part of the product name
    (input.development ? "Dev" : productionLabel)
  );
}

export function resolveServerBackedAppStageLabel(input: {
  readonly primaryServerVersion: string | null | undefined;
  readonly fallbackStageLabel: string;
}): string {
  return input.primaryServerVersion &&
    NIGHTLY_SERVER_VERSION_PATTERN.test(input.primaryServerVersion)
    ? // oxlint-disable-next-line t3code/no-untranslated-copy -- release channel name, part of the product name
      "Nightly"
    : input.fallbackStageLabel;
}

export function resolveServerBackedAppDisplayName(input: {
  readonly baseName: string;
  readonly fallbackDisplayName: string;
  readonly fallbackStageLabel: string;
  readonly primaryServerVersion: string | null | undefined;
}): string {
  const stageLabel = resolveServerBackedAppStageLabel({
    primaryServerVersion: input.primaryServerVersion,
    fallbackStageLabel: input.fallbackStageLabel,
  });

  return stageLabel === input.fallbackStageLabel
    ? input.fallbackDisplayName
    : formatAppDisplayName({ baseName: input.baseName, stageLabel });
}

/**
 * Names the open thread: `project / thread` on desktop, where the OS already
 * shows the app, with the app name appended in browser tabs.
 */
export function resolveWindowTitle(input: {
  readonly appDisplayName: string;
  readonly projectTitle: string | null;
  readonly threadTitle: string | null;
  /** The screen reader title: status, then thread, then project, since a screen reader reads from the start. */
  readonly screenReader?: { readonly threadStatus: string | null };
  readonly desktop: boolean;
}): string {
  const threadTitle = input.threadTitle?.trim() ?? "";
  const status = input.screenReader?.threadStatus;
  if (threadTitle === "") {
    return status ? `${status}: ${input.appDisplayName}` : input.appDisplayName;
  }

  const projectTitle = input.projectTitle?.trim() ?? "";
  const context =
    projectTitle === ""
      ? threadTitle
      : input.screenReader
        ? `${threadTitle} - ${projectTitle}`
        : `${projectTitle} / ${threadTitle}`;
  const title = status ? `${status}: ${context}` : context;
  return input.desktop ? title : `${title} - ${input.appDisplayName}`;
}
