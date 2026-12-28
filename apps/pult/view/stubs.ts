// The upstream modules the thread view replaces with files of ours, keyed by
// their path in `apps/web`, valued by the replacement's, both from `apps/pult`.
// The page's build resolves every import of a key to its value
// (`../vite.config.ts`); `apps/web` keeps the upstream module, so the code that
// imports it still typechecks, and the replacement states which upstream module
// it stands in for; a replacement's own import of that module is upstream's. A stub is how the thread view reaches what the app around it
// would provide; a hook point in `apps/web` is the exception, made when neither
// a stub nor a file of ours can do it.
export const STUBS: Readonly<Record<string, string>> = {
  // The composition root of the client runtime, over the connection the page owns.
  "../web/src/connection/runtime.ts": "view/connectionRuntime.ts",
  // The device panel's 3D phone models, 12 MB of assets: the panel shows the
  // flat stream without them.
  "../web/src/components/device/deviceModels.ts": "view/stubs/deviceModels.ts",
  // No panel toggles at the pane's top right, which are the workbench's business in Pult.
  "../web/src/components/chat/PanelLayoutControls.tsx": "view/panelLayoutControls.tsx",
  // The thread details: the shell's details' shelves over the thread view.
  "../web/src/components/chat/ThreadDetailsPanel.tsx": "view/ThreadDetailsPanel.tsx",
  // A moved thread stays readable: no follower to where it continues.
  "../web/src/components/chat/ThreadHandoffBanner.tsx": "view/stubs/ThreadHandoffBanner.ts",
  // Upstream's shortcuts gated to the view's elements, and the chords the workbench keeps.
  "../web/src/keybindings.ts": "view/keybindings.ts",
  // The provider registry without the provider packages, which the page leaves out.
  "../web/src/components/settings/providerDriverMeta.ts": "view/stubs/providerDriverMeta.ts",
  // No T3 marks (`TRADEMARK.md`): Pult's P on the timeline's rows, nothing in the pull request notice.
  "../web/src/components/T3Wordmark.tsx": "view/stubs/T3Wordmark.ts",
  "../web/src/components/T3AppIcon.tsx": "view/stubs/T3AppIcon.ts",
  // No offer to star upstream's repository from the user's GitHub account.
  "../web/src/components/GitHubStarPrompt.tsx": "view/stubs/GitHubStarPrompt.ts",
  // No Wrapped, upstream's year in review: its command leaves the composer.
  "../web/src/branding.ts": "view/stubs/branding.ts",
};
