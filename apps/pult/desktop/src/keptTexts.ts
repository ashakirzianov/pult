/**
 * The texts whose T3 names a Pult build keeps, each with its reason, where
 * upstream's other text takes Pult's names (`brand.ts`'s `upstreamText`;
 * `pult/decisions`, `upstream-text-renamed-at-build`). A text is source as it
 * stands, long enough to mean one thing, with any quote marks and white space;
 * `scripts/scan-names.ts` fails on one that a build does not have.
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
    text: "T3 Code (background compaction)",
    why: "the title of a Claude session forked for compaction, written to `~/.claude`, which T3 Code's app shares, and compared to reuse, delete and hide those forks (`claudePreparedCompaction.ts`, `AgentSessionScanner.ts`)",
  },
  {
    text: "[T3 Code ",
    why: "the start of the line that signs T3's guidance in an ACP session's history, written there by either app and looked for when the history is read again (`orchestrationInstructions.ts`)",
  },
  {
    text: 'CODEX_CLIENT_NAME = "T3 Code"',
    // The minified server bundle names the constant anew, and declares the next one after the comma.
    built: '= "T3 Code",',
    why: "Codex's client name and originator (`CodexProvider.ts`)",
  },
  {
    text: `name: "T3 Code",
  slug: "t3code",
  homepage: "https://t3.codes",
  checkpointEmail: "t3code@users.noreply.github.com",
  stackRebaseEmail: "noreply@t3.codes",
  analytics: {
    host: "https://ingest.t3.codes"`,
    why: "upstream's defaults, replaced by Pult's brand; the name also recognises a linked stock server's session (`serverBrand.ts`, `PeerLinks.ts`)",
  },
  {
    // Whole: minifying drops the constant's name and writes the address where it is used.
    text: "https://app.t3.codes",
    why: "the hosted app's address, which links and provider sign-in returns are compared with (`connectAuth.ts`, `providerAuthReturnUrl.ts`)",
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
    why: "the script that installs T3 Code's `t3` (`tunnel.ts`, `install.ts`)",
  },
  {
    text: "https://t3.codes/install.ps1",
    why: "the script that installs T3 Code's `t3` on Windows (`install.ts`)",
  },
  {
    text: "https://t3.codes/mobile",
    why: "T3 Code's phone app, since Pult has none (`branding.ts`)",
  },
  {
    text: "T3 Code app for iPhone and Android",
    why: "T3 Code's phone app (`WelcomePage.tsx`)",
  },
  {
    text: "T3 Code on your phone",
    why: "T3 Code's phone app (`WelcomePage.tsx`)",
  },
  {
    text: "The next version of the T3 Code phone app",
    why: "T3 Code's phone app, which draws Home Screen widgets (`TimelineAssistantRows.tsx`)",
  },
  {
    text: "with the T3 Code mobile app",
    why: "T3 Code's phone app, in `t3_widget_set`'s description (`homeWidgets/tools.ts`)",
  },
  {
    text: "adds the T3 Code widget, and picks this one by title. It updates when the T3 Code app syncs.",
    why: "T3 Code's phone app, its widget and its sync (`homeWidgets/handlers.ts`)",
  },
  {
    text: "· T3 Code ${device.appVersion}",
    built: "· T3 Code ${",
    why: "the phone app's version (`MobileClientsUserProfilePage.logic.ts`)",
  },
  {
    text: "T3 Code for GitHub",
    why: "the name of T3 Code's GitHub app (`definition.ts`)",
  },
  {
    text: "Remote: phones, other computers, app.t3.codes",
    why: "the hosted app, as a policy names it (`policyTemplates.ts`)",
  },
  {
    text: '"hosted" ? "(app.t3.codes)"',
    why: "a client that is the hosted app (`TriageService.ts`)",
  },
  {
    text: "the website (app.t3.codes)",
    why: "the hosted app, in upstream's triage playbook (`triagePrompt.ts`)",
  },
  {
    text: "Outside MCP clients get app.t3.codes thread links",
    why: "where those links lead (`McpOAuth.ts`)",
  },
  {
    text: "support engineer for T3 Code (https://github.com/pingdotgg/t3code)",
    why: "T3 Code's repository, in upstream's triage playbook (`triagePrompt.ts`)",
  },
  {
    text: "is not T3 Code, so its triage",
    why: "what Pult's triage says of T3 Code (`localTriagePlaybook.ts`)",
  },
  {
    text: "T3 Code's repository",
    why: "what Pult's triage leaves alone (`localTriagePlaybook.ts`, `TriageDraftHero.tsx`)",
  },
  {
    text: "T3 Code's releases",
    why: "what `t3 update` and Pult's triage must not install (`update.ts`, `localTriagePlaybook.ts`)",
  },
  {
    text: "Another T3 Code server",
    why: "the other server on the same home may be T3 Code's (`DesktopHomeOwner.ts`, `DesktopWslBackend.ts`)",
  },
  {
    text: "T3 Code background service",
    why: "the service `t3 service install` and `t3 up` set up runs T3 Code's release (`bootService.ts`, `DesktopHomeOwner.ts`)",
  },
  {
    text: "T3 Code service",
    why: "the same service (`service.ts`, `bootService.ts`, `serviceLauncher.ts`)",
  },
  {
    text: "Install T3 Code as a background service",
    why: "it installs T3 Code's release (`service.ts`)",
  },
  {
    text: "Description=T3 Code server",
    why: "the same service's systemd unit (`bootService.ts`)",
  },
  {
    text: "<Description>T3 Code server</Description>",
    why: "the same service's Windows task (`bootService.ts`)",
  },
  {
    text: "T3 Code still runs here in the background",
    why: "the service runs T3 Code's release (`up.ts`)",
  },
  {
    text: "Update and restart T3 Code?",
    why: "the service runs T3 Code's release (`up.ts`)",
  },
  {
    text: "Updating T3 Code. Running agent turns will stop",
    why: "the service runs T3 Code's release (`up.ts`)",
  },
  {
    text: "Restarting T3 Code. Running agent turns will stop",
    why: "the service runs T3 Code's release (`up.ts`)",
  },
  {
    text: "T3 Code will stop when your last login session ends",
    why: "the service runs T3 Code's release (`bootService.ts`)",
  },
  {
    text: "systemd cannot run T3 Code from",
    why: "the service runs T3 Code's release (`bootService.ts`)",
  },
  {
    text: "Protect the T3 Code server from agents",
    why: "the service runs T3 Code's release (`service.ts`)",
  },
  {
    text: "as the user that runs T3 Code",
    why: "the service runs T3 Code's release (`service.ts`)",
  },
  {
    text: "Keeps T3 Code running when agents fill",
    why: "the service runs T3 Code's release (`service.ts`)",
  },
  {
    text: "reserves memory for the T3 Code server",
    why: "the service runs T3 Code's release (`service.ts`)",
  },
  {
    text: "Protected T3 Code. Memory protection applies",
    why: "the service runs T3 Code's release (`service.ts`)",
  },
  {
    text: "Protected T3 Code's OOM score",
    why: "the service runs T3 Code's release (`service.ts`)",
  },
  {
    text: "a T3 Code version before 0.1.0",
    why: "T3 Code's version line, whose 0.1.0 changed the database: Pult's own is all before it (`doctor.ts`)",
  },
  {
    text: "Stop the T3 Code server and desktop app, including any version before 0.1.0",
    why: "the same (`DatabaseMaintenance.ts`)",
  },
  {
    text: "Stop T3 Code server process",
    why: "the other server or app on this home may be T3 Code's (`DatabaseMaintenance.ts`)",
  },
  {
    text: "Close other T3 Code apps",
    why: "the other server or app on this home may be T3 Code's (`DatabaseMaintenance.ts`)",
  },
  {
    text: "The T3 Code server at",
    why: "the other server or app on this home may be T3 Code's (`runningServer.ts`)",
  },
  {
    text: "Could not reach the T3 Code server at",
    why: "the other server or app on this home may be T3 Code's (`thread.ts`)",
  },
  {
    text: "This T3 Code server has no ${this.tool} tool. Update T3 Code, then retry",
    why: "the other server or app on this home may be T3 Code's (`thread.ts`)",
  },
  {
    text: "No T3 Code server is running from this T3 home",
    why: "the other server or app on this home may be T3 Code's (`policy.ts`)",
  },
  {
    text: "A T3 Code server already owns",
    why: "the other server on the same home may be T3 Code's (`serverOwnership.ts`)",
  },
  {
    text: "A T3 Code server is already running",
    why: "the running server may be T3 Code's (`config.ts`, `connect.ts`)",
  },
  {
    text: "Another T3 Code process",
    why: "the other process on the same home may be T3 Code's (`Sqlite.ts`)",
  },
  {
    text: "another T3 Code process",
    why: "the same, in a database error (`UserFacingErrors.ts`)",
  },
  {
    text: "No running T3 Code server",
    why: "the server looked for on this home may be T3 Code's (`pair.ts`, `thread.ts`)",
  },
  {
    text: "The running T3 Code server",
    why: "the server found on this home may be T3 Code's (`pair.ts`)",
  },
  {
    text: "a running T3 Code server",
    why: "the server looked for on this home may be T3 Code's (`usage.ts`)",
  },
  {
    text: "the running T3 Code server",
    why: "the server found on this home may be T3 Code's (`usage.ts`, `connect.ts`)",
  },
  {
    text: "another T3 Code server may be using it",
    why: "the other server on this machine may be T3 Code's (`AcpRegistrySupport.ts`)",
  },
  {
    text: "a different T3 Code server",
    why: "the server on that port may be T3 Code's (`pair.ts`)",
  },
  {
    text: "is not a T3 Code server",
    why: "what is on that port may be neither's (`pair.ts`)",
  },
  {
    text: "If a T3 Code app on another machine started it over SSH",
    why: "the other machine's app may be T3 Code's (`DesktopHomeOwner.ts`)",
  },
  // Another machine's server or app, which may be T3 Code's.
  {
    text: "T3 Code on ${{ host",
    why: "the host's server may be T3 Code's (`diagnosis.ts`, `hostFreeze.ts`)",
  },
  {
    text: "T3 Code on <Var>",
    built: 'T3 Code on ",',
    why: "the environment's server may be T3 Code's (`DatabaseStorageNotice.tsx`, `UseInAnotherAppDialog.tsx`)",
  },
  {
    text: "Update T3 Code on ${{ environment",
    why: "the environment's server may be T3 Code's",
  },
  {
    text: "Update T3 Code on this environment",
    why: "the environment's server may be T3 Code's (`RenameEnvironmentDialog.tsx`)",
  },
  {
    text: "Update T3 Code on it",
    why: "the other machine's server may be T3 Code's (`NewThreadLinkView.tsx`, `scopedSettings.ts`)",
  },
  {
    text: "update T3 Code on that machine",
    why: "that machine's server may be T3 Code's",
  },
  {
    text: "Update T3 Code on the other machine",
    why: "the other machine's server may be T3 Code's (`ThreadHandoff.ts`)",
  },
  {
    text: "the T3 Code version this environment runs",
    why: "the environment's server may be T3 Code's (`scopedSettings.ts`)",
  },
  {
    text: "the T3 Code server runs outside the Windows desktop session",
    why: "a server on Windows is T3 Code's, since Pult has no Windows build (`editor.ts`)",
  },
  {
    text: "T3 Code is running on",
    why: "the host's server may be T3 Code's (`diagnosis.ts`)",
  },
  {
    text: "runs an older T3 Code",
    why: "the other server may be T3 Code's (`diagnosis.ts`, `ScheduledTasksSettings.tsx`)",
  },
  // Two entries, since the scan reads only `built`: the source's form stays in the web client
  // a renaming build ships, which skips the compiler that splits it as the catalogs do.
  {
    text: "runs T3 Code ${{ serverVersion",
    why: "the other server may be T3 Code's, and its version is T3 Code's line (`platform.ts`)",
  },
  {
    text: 'runs T3 Code ",',
    why: "the catalogs' form of the text above",
  },
  {
    text: "a different T3 Code install",
    why: "what answers at that address may be T3 Code's (`errors.ts`)",
  },
  {
    text: "a compatible T3 Code version",
    why: "the host's server may be T3 Code's (`outdatedHostUpdate.ts`)",
  },
  {
    text: "the same T3 Code version",
    why: "the server may be T3 Code's, and the versions compared are T3 Code's line (`versionSkew.ts`)",
  },
  {
    text: "Update this environment's T3 Code server",
    why: "the environment's server may be T3 Code's",
  },
  {
    text: "Update your T3 Code servers",
    why: "the environments' servers may be T3 Code's",
  },
  {
    text: "Update the T3 Code desktop apps",
    why: "the other machines' apps may be T3 Code's (`ServerUpdateAction.tsx`)",
  },
  {
    text: "Update the T3 Code desktop app",
    why: "the other machines' apps may be T3 Code's (`ServerUpdateAction.tsx`)",
  },
  {
    text: "restart T3 Code there",
    why: "the host's server may be T3 Code's (`SavedEnvironmentRows.tsx`)",
  },
  {
    text: "now restarts T3 Code there",
    why: "the environment's server may be T3 Code's (`DatabaseStorageNotice.tsx`)",
  },
  {
    text: "update T3 Code there",
    why: "the other machine's server may be T3 Code's (`WrappedPage.tsx`)",
  },
  {
    text: "check T3 Code's log on",
    why: "the host's server may be T3 Code's (`diagnosis.ts`)",
  },
  {
    text: "Start T3 Code there",
    why: "the other machine's server may be T3 Code's (`linkRequest.ts`)",
  },
  {
    text: "T3 Code there restarts",
    why: "the other machine's server may be T3 Code's",
  },
  {
    text: "Restarts T3 Code there",
    why: "the other machine's server may be T3 Code's",
  },
  {
    text: "another machine running T3 Code",
    why: "a machine to link may run T3 Code (`LinkedEnvironmentsSettings.tsx`)",
  },
  {
    text: "nother T3 Code environment",
    why: "an environment to link, or to hand off from, may be T3 Code's (`environment.ts`, `tools.ts`)",
  },
  {
    text: "other T3 Code environments",
    why: "environments to link may be T3 Code's (`environment.ts`)",
  },
  {
    text: "not as a T3 Code environment this version understands",
    why: "a peer may be T3 Code's (`PeerLinks.ts`)",
  },
  {
    text: "runs a T3 Code version that",
    why: "a peer may be T3 Code's (`PeerLinks.ts`, `PeerThreadRelay.ts`)",
  },
  {
    text: "instead of T3 Code. That is usually",
    why: "a peer may be T3 Code's (`PeerMcpClient.ts`)",
  },
  {
    text: "reporting that T3 Code there is down",
    why: "a peer may be T3 Code's (`PeerMcpClient.ts`)",
  },
  // Texts the new name made false, which keep T3 Code's by Anton's ruling (`upstream-text-renamed-at-build`).
  {
    text: "Eligible usage in T3 Code uses your ChatGPT plan",
    why: "OpenAI knows the app by T3 Code's name, the client Codex reports (`CODEX_CLIENT_NAME`; `ChatGptWelcomeCoordinator.tsx`)",
  },
  {
    text: "I've reached the limit for using my ChatGPT plan in T3 Code",
    why: "the request a user copies to their workspace's admin, worded by OpenAI's partner guidelines, under the name OpenAI knows (`usageLimits.ts`)",
  },
  {
    text: "</Var> accounts in T3 Code.",
    built: '" accounts in T3 Code."',
    why: "T3's advice, linked to T3 Code's FAQ (`MultipleAccountsNote.tsx`)",
  },
  {
    text: "run T3 Code on it and connect to that environment",
    why: "a Windows host can run T3 Code, and Pult has no Windows app (`SshDeviceHost.ts`)",
  },
  {
    text: "Run T3 Code in this terminal and open it in your browser",
    why: "`t3 --help`, whose `t3 up` sets up T3 Code's release for other devices (`binCli.ts`)",
  },
  {
    text: "Run T3 Code in this terminal without opening a browser",
    why: "`t3 serve --help`, which says the background service runs it too, and that service runs T3 Code's release (`serverCommand.ts`)",
  },
  {
    text: "Send feedback about T3 Code to the T3 team",
    why: "`t3 feedback --help`: feedback goes to T3's team, and Pult's brand has nowhere to send it (`feedback.ts`, `brand.ts`)",
  },
  {
    text: "Disabled stops T3 Code from sending product usage data",
    why: "a policy's help on usage data, true of T3 Code, while Pult's brand sends none (`policyTemplates.ts`, `brand.ts`)",
  },
  {
    text: "T3 Code's own sidebar thread rows",
    why: "`t3_theme_set` arranges the served web client's sidebar, not the shell's, which the next words send to the project's files (`orchestrationInstructions.ts`; ruled by Omega, 2026-12-22)",
  },
  {
    text: 'Revoke "T3 Code · …" or',
    why: "a peer link made before the rename carries T3 Code's name, one made after Pult's (`LinkedEnvironmentsSettings.tsx`, `PeerLinks.ts`)",
  },
  // The custom frontend picker's footer (`DesktopFrontendPages.ts`): the frontend loaded is the
  // user's pick, its guide T3's, and the terms T3 Tools'. Ruled by Omega, 2026-12-11.
  {
    text: "https://t3.codes/docs/custom-frontends",
    why: "T3's guide to custom frontends, which the picker follows",
  },
  {
    text: "https://t3.codes/terms-of-service#liability",
    why: "T3 Tools' terms, which the liability line cites",
  },
  {
    text: "Use at your own risk. T3 Tools’ liability is limited.",
    why: "T3 Tools' liability, under its terms",
  },
  { text: "Die Haftung von T3 Tools ist beschränkt.", why: "the catalogs' form of the text above" },
  {
    text: "La responsabilidad de T3 Tools es limitada.",
    why: "the catalogs' form of the text above",
  },
  {
    text: "La responsabilité de T3 Tools est limitée.",
    why: "the catalogs' form of the text above",
  },
  { text: "T3 Tools の責任には制限があります。", why: "the catalogs' form of the text above" },
  { text: "T3 Tools의 책임은 제한됩니다.", why: "the catalogs' form of the text above" },
  {
    text: "Odpowiedzialność T3 Tools jest ograniczona.",
    why: "the catalogs' form of the text above",
  },
  {
    text: "A responsabilidade da T3 Tools é limitada.",
    why: "the catalogs' form of the text above",
  },
  { text: "Ответственность T3 Tools ограничена.", why: "the catalogs' form of the text above" },
  { text: "T3 Tools har begränsat ansvar.", why: "the catalogs' form of the text above" },
  { text: "T3 Tools 的责任有限。", why: "the catalogs' form of the text above" },
  // German for the `t3_*` tools, which upstream's English calls "T3 tools" and no build renames,
  // not T3 Tools the company (`de.json`'s `7691b8f075264bbf`, `8da6d26f2524bdc3`,
  // `0bbbf11cb77ddc50`). Ruled by Omega, 2026-12-22.
  {
    // Split at the count, as the catalogs have it, with or without spaces.
    text: 'T3-Tools ", ["count"], "-mal',
    why: "the `t3_*` tools searched or tried a number of times",
  },
  { text: "Durchsuchen von T3-Tools", why: "the `t3_*` tools' search declined or stopped" },
  { text: "T3-Tools durchsucht", why: "the `t3_*` tools' search completed" },
  { text: "T3-Tools werden durchsucht", why: "the `t3_*` tools' search in progress" },
  {
    text: "T3-Tools konnten nicht durchsucht werden",
    why: "the `t3_*` tools' search failed",
  },
  // Pult's own texts, and others'.
  {
    text: "T3 Connect is not available in Pult.",
    why: "the service Pult does not offer (`platform.ts`)",
  },
  {
    text: "not as a Pult or T3 Code server",
    why: "a server may be T3 Code's (`probe.ts`)",
  },
  {
    text: "Patched in T3 Code",
    why: "upstream's patch of a third-party package, `@ff-labs/fff-node`, in its comments",
  },
  {
    text: "Copyright (c) 2026 T3 Tools Inc.",
    why: "the MIT notice, which goes with every copy (`LICENSE`)",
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
