import type { DesktopAppBranding } from "@t3tools/contracts/ipc";
import {
  formatAppDisplayName,
  resolveHostedAppChannelLabel,
  resolveWebAppStageLabel,
  type WebBrand,
} from "./branding.logic";

function readInjectedDesktopAppBranding(): DesktopAppBranding | null {
  if (typeof window === "undefined") {
    return null;
  }

  return window.desktopBridge?.getAppBranding() ?? null;
}

// Pult: the build's brand, from vite.config.ts. Pult's own page builds this module without one.
declare const __T3CODE_WEB_BRAND__: WebBrand | undefined;
export const webBrand: WebBrand =
  typeof __T3CODE_WEB_BRAND__ === "undefined"
    ? {
        baseName: "T3 Code",
        productionStageLabel: true,
        wordmarkUrl: null,
        t3Repository: true,
        dataNotice: null,
        hidesAgentFeedback: false,
        hidesTelemetry: false,
        hidesWrapped: false,
        renamesUpstreamText: false,
      }
    : __T3CODE_WEB_BRAND__;

const injectedDesktopAppBranding = readInjectedDesktopAppBranding();
const hostedAppChannel = import.meta.env.VITE_HOSTED_APP_CHANNEL?.trim().toLowerCase();

export const HOSTED_APP_CHANNEL =
  hostedAppChannel === "latest" || hostedAppChannel === "nightly" ? hostedAppChannel : null;
export const HOSTED_APP_CHANNEL_LABEL = resolveHostedAppChannelLabel(HOSTED_APP_CHANNEL);
export const APP_BASE_NAME = injectedDesktopAppBranding?.baseName ?? webBrand.baseName;
export const APP_WORDMARK_URL = webBrand.wordmarkUrl;
export const APP_STAGE_LABEL =
  injectedDesktopAppBranding?.stageLabel ??
  resolveWebAppStageLabel({
    hostedAppChannel: HOSTED_APP_CHANNEL,
    development: import.meta.env.DEV,
    productionStageLabel: webBrand.productionStageLabel,
  });
export const APP_DISPLAY_NAME =
  injectedDesktopAppBranding?.displayName ??
  formatAppDisplayName({ baseName: APP_BASE_NAME, stageLabel: APP_STAGE_LABEL });
export const APP_VERSION = import.meta.env.APP_VERSION || "0.0.0";
export const DESKTOP_DOWNLOAD_URL = "https://t3.codes/download";
// Redirects to the App Store or Google Play to match the phone that opens it.
export const MOBILE_APP_URL = "https://t3.codes/mobile";
