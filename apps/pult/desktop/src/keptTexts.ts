/**
 * The texts whose T3 names a Pult build keeps, each with its reason, where
 * upstream's other text takes Pult's names (`brand.ts`'s `upstreamText`;
 * `pult/decisions`, `upstream-text-renamed-at-build`). A text is source as it
 * stands, long enough to mean one thing; `scripts/scan-names.ts` fails on one
 * that a build does not have.
 */
import type { KeptText } from "../../../../scripts/lib/upstream-text.ts";

const keptTexts: ReadonlyArray<KeptText> = [
  // Values that code compares.
  {
    text: "Written by T3 Code: runs the desktop app's bundled t3 CLI.",
    why: "how the app recognises a `t3` launcher it wrote, those already installed among them (`DesktopCliShim.ts`)",
  },
  {
    text: "Name=T3 Code SnapShots",
    why: "a line of the KDE helper's desktop entry, which the app compares whole with the installed one, at a path T3 Code's app shares (`KdeSnapShot.ts`)",
  },
  {
    text: "snap-shot@t3.codes",
    why: "the GNOME extension's id, which GNOME and the app find it by (`gnome-extension/bundle.json`)",
  },
  {
    text: 'url.origin === "https://app.t3.codes"',
    why: "the hosted app a provider sign-in may return to (`providerAuthReturnUrl.ts`)",
  },
  {
    text: 'DEFAULT_HOSTED_APP_URL = "https://app.t3.codes"',
    why: "the hosted app's address, which links are compared with (`connectAuth.ts`)",
  },
  {
    text: "https://t3.codes/schema/t3.json",
    why: "the id of `t3.json`'s schema, which projects' files name (`t3ProjectFile.ts`)",
  },
  {
    text: '.replaceAll("Pult", "T3 Code").replaceAll("Hosted Connect", "T3 Connect")',
    why: "the build's own patch, which puts upstream's names back before a translation's key is hashed (`upstream-text.ts`)",
  },
  // True references to T3 Code.
  {
    text: "Checked-in project configuration for T3 Code (t3.json at the repository root). See https://t3.codes for documentation.",
    why: "`t3.json` is T3 Code's format, and its documentation is there (`t3ProjectFile.ts`)",
  },
  {
    text: "T3 Code Relay API",
    why: "the title of T3's relay's API, a service Pult does not run (`relay.ts`)",
  },
  {
    text: "https://t3.codes/install.sh",
    why: "the script that installs T3 Code's `t3` on an SSH host (`tunnel.ts`)",
  },
  {
    text: "Another T3 Code server",
    why: "the other server on the same home may be T3 Code's (`DesktopHomeOwner.ts`, `DesktopWslBackend.ts`)",
  },
  {
    text: "The T3 Code background service",
    why: "the background service on the same home may be T3 Code's (`DesktopHomeOwner.ts`)",
  },
  {
    text: "If a T3 Code app on another machine started it over SSH",
    why: "the other machine's app may be T3 Code's (`DesktopHomeOwner.ts`)",
  },
  {
    text: "unofficial fork of T3 Code",
    why: "what Pult is, in About and in the package's description (`brand.ts`)",
  },
  {
    text: "not affiliated with, endorsed by, or maintained by T3 Tools, Inc.",
    why: "who Pult is not made by, in the package's description (`brand.ts`)",
  },
];

export default keptTexts;
