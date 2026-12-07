// Stands in for `apps/web`'s `src/keybindings.ts` (`./stubs.ts`): upstream's
// shortcuts, which its handlers resolve on the window wherever focus is, fire
// only while the keyboard is the view's, and leave the workbench the chords
// it keeps. Every other export is upstream's.
import * as Upstream from "~/keybindings";

export * from "~/keybindings";

/**
 * The view's elements in the page: the roots the shell mounts it in
 * (`ThreadView.tsx`, `PreviewMount.tsx`, `browserHost.tsx`) and base-ui's
 * portal node for its popovers, menus and dialogs.
 */
const VIEW_ELEMENTS = ".pult-thread-view, .pult-view-theme, [data-base-ui-portal]";

/**
 * The view's chords that are the workbench's in Pult: Cmd+Shift+P, the
 * Command Palette, over Pin Thread; Cmd+Shift+S, Save As, over Settle
 * Thread, which would settle in place, bypassing the shell's move to the next
 * card; Cmd+Shift+G, Source Control, over the branch picker. By key, so a
 * user's own binding of those commands elsewhere still works, in the composer
 * too, whose strikethrough gives Cmd+Shift+S up (`ThreadView.tsx`).
 */
const WORKBENCH_CHORDS = new Set(["KeyP", "KeyS", "KeyG"]);

function isViewKey(event: Upstream.ShortcutEventLike): boolean {
  const target = event.target ?? document.activeElement;
  if (!(target instanceof Element) || target.closest(VIEW_ELEMENTS) === null) return false;
  const code = event.code ?? `Key${event.key.toUpperCase()}`;
  // Cmd+Alt+B, upstream's right panel toggle, is Pult: Show and Hide Details (`src/details/`);
  // Cmd+Alt+E would open that panel maximized, with no control here to restore it.
  const mod = event.metaKey || event.ctrlKey;
  if (mod && event.altKey && !event.shiftKey && (code === "KeyB" || code === "KeyE")) return false;
  if (!mod || !event.shiftKey || event.altKey) return true;
  if (!WORKBENCH_CHORDS.has(code)) return true;
  // An open project list keeps Cmd+Shift+P, which pins its highlighted project.
  return code === "KeyP" && target.closest('[role="combobox"][aria-expanded="true"]') !== null;
}

type Keybindings = Parameters<typeof Upstream.resolveShortcutCommand>[1];

const unboundCache = new WeakMap<Keybindings, Keybindings>();

/**
 * The keybindings less Send and Go to Next Thread, which moves through the
 * sidebar's thread order, which Pult does not mount: without it the view opens
 * a new draft. Unbound, its chord falls to what else binds it (Cmd+Enter is a
 * plain send, Cmd+Shift+Enter under the modifier send setting steers the
 * queue). Cached by identity, as upstream's resolver caches its index.
 */
function unbound(keybindings: Keybindings): Keybindings {
  let filtered = unboundCache.get(keybindings);
  if (filtered === undefined) {
    filtered = keybindings.filter((binding) => binding.command !== "composer.sendAndNextThread");
    unboundCache.set(keybindings, filtered);
  }
  return filtered;
}

export const resolveShortcutCommand: typeof Upstream.resolveShortcutCommand = (
  event,
  keybindings,
  options,
) =>
  isViewKey(event) ? Upstream.resolveShortcutCommand(event, unbound(keybindings), options) : null;

export const resolveChatShortcutCommand: typeof Upstream.resolveChatShortcutCommand = (
  event,
  primaryKeybindings,
  activeKeybindings,
  options,
) =>
  isViewKey(event)
    ? Upstream.resolveChatShortcutCommand(
        event,
        unbound(primaryKeybindings),
        unbound(activeKeybindings),
        options,
      )
    : null;

/** Upstream's matchers of one command's shortcut, gated as the resolvers are. */
function gated<Rest extends unknown[]>(
  matches: (event: Upstream.ShortcutEventLike, ...rest: Rest) => boolean,
) {
  return (event: Upstream.ShortcutEventLike, ...rest: Rest) =>
    isViewKey(event) && matches(event, ...rest);
}

export const isTerminalToggleShortcut: typeof Upstream.isTerminalToggleShortcut = gated(
  Upstream.isTerminalToggleShortcut,
);
export const isTerminalSplitShortcut: typeof Upstream.isTerminalSplitShortcut = gated(
  Upstream.isTerminalSplitShortcut,
);
export const isTerminalSplitVerticalShortcut: typeof Upstream.isTerminalSplitVerticalShortcut =
  gated(Upstream.isTerminalSplitVerticalShortcut);
export const isTerminalNewShortcut: typeof Upstream.isTerminalNewShortcut = gated(
  Upstream.isTerminalNewShortcut,
);
export const isTerminalCloseShortcut: typeof Upstream.isTerminalCloseShortcut = gated(
  Upstream.isTerminalCloseShortcut,
);
export const isDiffToggleShortcut: typeof Upstream.isDiffToggleShortcut = gated(
  Upstream.isDiffToggleShortcut,
);
export const isOpenFavoriteEditorShortcut: typeof Upstream.isOpenFavoriteEditorShortcut = gated(
  Upstream.isOpenFavoriteEditorShortcut,
);
