// Pult's hook point, not upstream's: how the app around the view presents one mount's composer, and
// what its sends carry. Pult sets it on a Star's tab and channels' drafts, its composer strip, the
// replies to extensions' rows and the server's drafts of new threads (`apps/pult/src/stars/tab.tsx`,
// `view/ThreadView.tsx`, `src/extensions/index.ts`, `src/threads/pane.tsx`).
import type { ExtensionComposed, MessageHeader, ProviderInteractionMode } from "@t3tools/contracts";
import { createContext, use, useSyncExternalStore } from "react";

/** A value the app keeps and changes, read live. */
export interface ShellValue<Value> {
  get(): Value;
  subscribe(listener: () => void): () => void;
}

export interface ShellComposerOptions {
  /** Whether a draft rests on upstream's hero, its headline over a centred composer; false keeps its composer where a thread's sits. */
  readonly draftHero: boolean;
  /** The composer's resting placeholder in place of upstream's default; null for upstream's. */
  readonly placeholder: ShellValue<string> | null;
  /** The tags a thread created by this composer's draft is created with (a Star channel's); null for none. */
  readonly creationTags: ReadonlyArray<string> | null;
  /** The title a thread created by this composer's draft takes, read as it is sent, in place of one from its message (a server's draft's); null, or null read, for upstream's. */
  readonly creationTitle: ShellValue<string | null> | null;
  /** The interaction mode a thread created by this composer's draft starts in, read as it is sent (a server's draft's, a plan draft's plan); null for upstream's default. */
  readonly creationInteractionMode: ShellValue<ProviderInteractionMode> | null;
  /** Takes a project picked in the draft's hero in place of upstream's move of the draft (a server's draft, whose project the app keeps); null for upstream's. */
  readonly moveDraft:
    | ((project: { readonly environmentId: string; readonly projectId: string }) => void)
    | null;
  /** The height, a CSS length, the message input grows to before it scrolls (a draft's tab, the pane's height less the composer's own); null for upstream's. */
  readonly inputMaxHeight: string | null;
  /** The header the message that creates a thread from this composer's draft carries (a Star channel's, `messageHeader.ts`); null for none. */
  readonly creationHeader: ShellValue<MessageHeader> | null;
  /** The reply this composer writes (an answer to an ask): where it goes and the replies suggested; null for a plain message. */
  readonly reply: ShellReply | null;
  /**
   * Hands each send to the app (an extension's handled composer or reply box): called at each Send before any wait, holding nothing,
   * since an early return may follow; its answer is called at most once with what uploads the attachments and makes the message. No
   * message is drawn, the content stays until the answer, the draft becomes no thread, and no environment, branch or access shows.
   */
  readonly send: (() => (message: () => Promise<ExtensionComposed>) => Promise<unknown>) | null;
  /**
   * An ask's reply box, whose `send` picks the model and takes text, citations and attachments: no
   * model control, nor the settings beside it, no menu opens on a typed `@`, `/`, `$` or `#`, which
   * stay text, and it shows its send's error itself. `locked` while a reply of its draft is on its
   * way, from this view or another, since the answer clears the draft. Null for any other composer.
   */
  readonly replyBox: { readonly locked: ShellValue<boolean> } | null;
}

export interface ShellReply {
  /** Where the reply arrives, named on a line above the message input (`ComposerReplySuggestions`) all the while it is written; null for no line (a reply box under what it answers). */
  readonly destination: ShellValue<ShellReplyDestination> | null;
  /** The replies its poster suggests, offered above the message input (`ComposerReplySuggestions`). */
  readonly suggestions: ShellValue<ReadonlyArray<string>>;
}

/** A reply's destination as its line names it: "Reply to <name> · <note>". */
export interface ShellReplyDestination {
  readonly name: string;
  /** What the app tells of it after the name (a channel asleep, a thread settled); null for nothing. */
  readonly note: string | null;
  /** Opens the thread the reply goes into, the name drawn as its link; null while there is none yet (a sleeping channel's draft). */
  readonly open: (() => void) | null;
}

/** Upstream's presentation, as its own app has it. */
export const ShellComposerOptions = createContext<ShellComposerOptions>({
  draftHero: true,
  placeholder: null,
  creationTags: null,
  creationTitle: null,
  creationInteractionMode: null,
  moveDraft: null,
  inputMaxHeight: null,
  creationHeader: null,
  reply: null,
  send: null,
  replyBox: null,
});

const NO_PLACEHOLDER: ShellValue<string | null> = { get: () => null, subscribe: () => () => {} };

const NONE: ReadonlyArray<string> = [];
const NO_SUGGESTIONS: ShellValue<ReadonlyArray<string>> = {
  get: () => NONE,
  subscribe: () => () => {},
};

/** The replies the app suggests for this composer's message; none outside a reply. */
export function useShellReplySuggestions(): ReadonlyArray<string> {
  const source = use(ShellComposerOptions).reply?.suggestions ?? NO_SUGGESTIONS;
  return useSyncExternalStore(source.subscribe, source.get);
}

const NO_DESTINATION: ShellValue<ShellReplyDestination | null> = {
  get: () => null,
  subscribe: () => () => {},
};

/** Where this composer's reply arrives; null outside a reply. */
export function useShellReplyDestination(): ShellReplyDestination | null {
  const source = use(ShellComposerOptions).reply?.destination ?? NO_DESTINATION;
  return useSyncExternalStore(source.subscribe, source.get);
}

const UNLOCKED: ShellValue<boolean> = { get: () => false, subscribe: () => () => {} };

/** Whether this composer is a reply box whose reply is on its way. */
export function useShellReplyLocked(): boolean {
  const source = use(ShellComposerOptions).replyBox?.locked ?? UNLOCKED;
  return useSyncExternalStore(source.subscribe, source.get);
}

/** The app's placeholder for the composer, or null for upstream's. */
export function useShellPlaceholder(): string | null {
  const source = use(ShellComposerOptions).placeholder ?? NO_PLACEHOLDER;
  return useSyncExternalStore(source.subscribe, source.get);
}
