// The drafts the shell keeps in the composer store, the servers' (`syncServerDrafts`) and the
// tagged ones, and the threads whose composer holds an unsent message, for the left panel's cards
// and the Stars' carry of unsent text: the composer store's, which the panel reaches through this
// module alone, so it need not load the whole view.
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type ProviderInteractionMode,
} from "@t3tools/contracts/providerPolicy";
import {
  replaceComposerContextReferences,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";

import {
  composerDraftHasUserContent,
  type DraftId,
  type DraftSessionState,
  useComposerDraftStore,
} from "~/composerDraftStore";
import type { ShellValue } from "~/components/chat/ShellComposerOptions";
import { newDraftId, newThreadId, randomUUID } from "~/lib/utils";

import {
  afterSave,
  afterTake,
  reconcile,
  type Seen,
  type ServerDraft,
  strategyOf,
  syncedOf,
  type SyncedFields,
  newestEmpty,
  touchesAny,
  workspaceOf,
} from "./draftSync.ts";

const DRAFT_KEY_PREFIX = "pult-shell.draft:";
/** A server's draft (`syncServerDrafts`), by its environment and id, apart from the projects' own. */
const SERVER_DRAFT_KEY_PREFIX = "pult-shell.server-draft:";

/**
 * A project's draft is the composer store's, minted by upstream's new-thread
 * handler and remembered here per project, in the page's localStorage beside
 * the store's own, until it becomes a server's draft (`adoptDraft`). A
 * tagged draft, whose thread is created with its tags (a Star channel's,
 * `pult:channel:<slug>`), is another draft of the project, one per tags,
 * minted here (`startTaggedDraft`) under its key as its logical project, so
 * upstream's handler never takes it for the project's. A server's draft
 * (`draft`, its id) is minted the same way under a key of its own, by its
 * environment and id (`syncServerDrafts`).
 */
export const draftKey = (
  environmentId: string,
  projectId: string,
  tags?: ReadonlyArray<string>,
  draft?: string,
) =>
  draft !== undefined
    ? `${SERVER_DRAFT_KEY_PREFIX}${environmentId}/${draft}`
    : `${DRAFT_KEY_PREFIX}${environmentId}/${projectId}${tags === undefined ? "" : `#${JSON.stringify(tags)}`}`;

/** Whether the draft is the one the target names: a tagged one by its key, the project's by its project and no tags. */
export function isDraftOf(
  target: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly tags?: ReadonlyArray<string>;
    readonly draft?: string;
  },
  session: DraftSessionState,
): boolean {
  const key = draftKey(target.environmentId, target.projectId, target.tags, target.draft);
  return target.tags === undefined && target.draft === undefined
    ? !isTaggedDraft(session) &&
        session.projectId === target.projectId &&
        session.environmentId === target.environmentId
    : session.logicalProjectKey === key;
}

/** Whether the draft is one the shell minted: a tagged one (`startTaggedDraft`) or a server's (`syncServerDrafts`). */
export const isTaggedDraft = (session: DraftSessionState) =>
  session.logicalProjectKey.startsWith(DRAFT_KEY_PREFIX) ||
  session.logicalProjectKey.startsWith(SERVER_DRAFT_KEY_PREFIX);

/** Mints the project's draft created with `tags`, remembered under its key; the composer store sets its model and modes as for any draft. */
export function startTaggedDraft(
  environmentId: string,
  projectId: string,
  tags: ReadonlyArray<string>,
): DraftId {
  const key = draftKey(environmentId, projectId, tags);
  const draftId = newDraftId();
  useComposerDraftStore.getState().setLogicalProjectDraftThreadId(
    key,
    scopeProjectRef(EnvironmentId.make(environmentId), ProjectId.make(projectId)),
    draftId,
    // Its thread is the channel's on this environment: load balancing never moves it.
    { threadId: newThreadId(), environmentSelection: "manual" },
  );
  localStorage.setItem(key, draftId);
  return draftId;
}

/** The project's remembered draft while the composer store still holds it, unsent: a sent one is its thread's, as upstream's new-thread handler reads it. */
export function heldDraft(
  environmentId: string,
  projectId: string,
  tags?: ReadonlyArray<string>,
  draft?: string,
): DraftId | null {
  const draftId = localStorage.getItem(
    draftKey(environmentId, projectId, tags, draft),
  ) as DraftId | null;
  const session =
    draftId === null ? null : useComposerDraftStore.getState().getDraftSession(draftId);
  // A server's draft is the one its key names, in whichever project it moved to.
  return session !== null &&
    (draft !== undefined || session.projectId === projectId) &&
    session.promotedTo == null
    ? draftId
    : null;
}

/** Whether the project's remembered draft is being sent: its thread asked for, not yet created, its send not yet failed. */
export function draftSending(
  environmentId: string,
  projectId: string,
  tags?: ReadonlyArray<string>,
): boolean {
  const draftId = localStorage.getItem(draftKey(environmentId, projectId, tags)) as DraftId | null;
  return (
    draftId !== null &&
    useComposerDraftStore.getState().getDraftSession(draftId)?.promotedTo != null
  );
}

/** Whether the server thread the view went to is the one the project's draft created, on the draft's environment or another. */
export function isPromotion(
  draft: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly tags?: ReadonlyArray<string>;
    readonly draft?: string;
  },
  environmentId: string,
  threadId: string,
): boolean {
  const draftId = localStorage.getItem(
    draftKey(draft.environmentId, draft.projectId, draft.tags, draft.draft),
  ) as DraftId | null;
  if (draftId === null) return false;
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  const redirect = store.getPromotedDraftRedirect(draftId);
  return (
    // Finalized, the draft is gone from the store but for the redirect its route follows.
    (redirect?.environmentId === environmentId && redirect.threadId === threadId) ||
    session?.threadId === threadId ||
    session?.promotedTo?.threadId === threadId ||
    store.getDraftIdByRef(
      scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(threadId)),
    ) === draftId
  );
}

/** A draft as its card shows it (`src/panel/drafts.ts`): a server's with its id; a tagged one, which has no card but tells the Stars a channel's draft is written in, with its tags; a project's own only while selected, before it becomes a server's (`adoptDraft`). */
export interface ProjectDraft {
  readonly environmentId: string;
  readonly projectId: string;
  readonly tags?: ReadonlyArray<string>;
  /** A server's draft's id; its card's `preview` is its title. */
  readonly draft?: string;
  /** Until when a server's draft is snoozed, on the Snoozed shelf. */
  readonly snoozedUntil?: string | null;
  /** A server's draft's title; a tagged one's prompt's first line, its context references by their labels, or its attachments' count; or empty. */
  readonly preview: string;
  readonly createdAt: string;
}

type ComposerDraft = ReturnType<typeof useComposerDraftStore.getState>["draftsByThreadKey"][string];

/** Every tagged draft that holds something the user wrote or attached, newest first: a project's own is shown by no card, and becomes a server's (`adoptDraft`). */
function readDrafts(): ReadonlyArray<ProjectDraft> {
  const store = useComposerDraftStore.getState();
  const drafts: ProjectDraft[] = [];
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (key === null || !key.startsWith(DRAFT_KEY_PREFIX)) continue;
    // A tagged draft's tags follow its project after a `#` (`draftKey`).
    const [project = "", tagged] = key.slice(DRAFT_KEY_PREFIX.length).split(/#(.*)/s);
    const [environmentId, projectId] = project.split("/");
    if (environmentId === undefined || projectId === undefined) continue;
    if (tagged === undefined) continue;
    const tags = JSON.parse(tagged) as ReadonlyArray<string>;
    const draftId = heldDraft(environmentId, projectId, tags);
    if (draftId === null) continue;
    const session = store.getDraftSession(draftId);
    const composer = store.draftsByThreadKey[draftId];
    if (
      session === null ||
      session.promotedTo != null ||
      composer === undefined ||
      !composerDraftHasUserContent(composer)
    )
      continue;
    drafts.push({
      environmentId,
      projectId,
      tags,
      preview: preview(composer),
      createdAt: session.createdAt,
    });
  }
  return drafts.toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));
}

function preview(composer: ComposerDraft): string {
  const line =
    replaceComposerContextReferences(composer.prompt, (occurrence) => occurrence.label)
      .trim()
      .split("\n", 1)[0] ?? "";
  if (line.length > 0) return line;
  // `images` mirrors `persistedAttachments` once rehydrated, hence the larger of the two, as upstream counts.
  const attachments =
    Math.max(composer.images.length, composer.persistedAttachments.length) +
    composer.files.length +
    composer.terminalContexts.length +
    composer.previewAnnotations.length +
    composer.reviewComments.length;
  return `${attachments} attachment${attachments === 1 ? "" : "s"}`;
}

/** The threads whose composer holds something the user wrote or attached, keyed `<environmentId>/<threadId>` as the shell's store keys them. */
function readUnsentThreads(): ReadonlyArray<string> {
  const { draftsByThreadKey } = useComposerDraftStore.getState();
  const keys: string[] = [];
  for (const [key, composer] of Object.entries(draftsByThreadKey)) {
    // A thread's composer is under its scoped key, `<environmentId>:<threadId>`; a draft's under its draft id, which parses as none or, a queued run's edit, as no thread a card shows.
    const thread = parseScopedThreadKey(key);
    if (thread !== null && composerDraftHasUserContent(composer))
      keys.push(`${thread.environmentId}/${thread.threadId}`);
  }
  return keys.toSorted();
}

let drafts: ReadonlyArray<ProjectDraft> = readDrafts();
let unsentThreads: ReadonlySet<string> = new Set(readUnsentThreads());
const listeners = new Set<() => void>();
const unsentListeners = new Set<() => void>();

// One subscription for every card: the lists are read again on each change of the store, and told only when they differ.
useComposerDraftStore.subscribe(() => {
  const next = readDrafts();
  if (JSON.stringify(next) !== JSON.stringify(drafts)) {
    drafts = next;
    for (const listener of listeners) listener();
  }
  const unsent = readUnsentThreads();
  if (unsent.length !== unsentThreads.size || unsent.some((key) => !unsentThreads.has(key))) {
    unsentThreads = new Set(unsent);
    for (const listener of unsentListeners) listener();
  }
});

/** The threads with an unsent message for `useSyncExternalStore`: the same set until one is added or gone. */
export const threadsWithUnsentMessages = {
  get: () => unsentThreads,
  subscribe(listener: () => void): () => void {
    unsentListeners.add(listener);
    return () => {
      unsentListeners.delete(listener);
    };
  },
};

/** The tagged drafts written in, for `useSyncExternalStore`: the same array until one would change. */
export const projectDrafts = {
  get: () => drafts,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

/** A composer the shell shows: a thread's, or a project's draft's, its own, a tagged one or a server's (`draftKey`). */
export type ComposerTarget =
  | { readonly kind: "thread"; readonly environmentId: string; readonly threadId: string }
  | {
      readonly kind: "draft";
      readonly environmentId: string;
      readonly projectId: string;
      readonly tags?: ReadonlyArray<string>;
      readonly draft?: string;
    };

/** The composer store's key for a thread's composer, or a project's draft's while the store holds it. */
export function composerKey(target: ComposerTarget) {
  return target.kind === "thread"
    ? scopeThreadRef(EnvironmentId.make(target.environmentId), ThreadId.make(target.threadId))
    : heldDraft(target.environmentId, target.projectId, target.tags, target.draft);
}

/** Whether the composer of a thread or of a project's draft holds anything the user wrote or attached, for the status strip's composer entry. */
export function composerHasContent(target: ComposerTarget): boolean {
  const key = composerKey(target);
  const composer = key === null ? null : useComposerDraftStore.getState().getComposerDraft(key);
  return composer !== null && composerDraftHasUserContent(composer);
}

/**
 * Whether the composer holds what a Star's carry moves it for, text (its
 * context references aside), images or files; null for a project's draft
 * the store does not hold.
 */
export function composerHoldsText(target: ComposerTarget): boolean | null {
  const key = composerKey(target);
  if (key === null) return null;
  const composer = useComposerDraftStore.getState().getComposerDraft(key);
  return (
    composer !== null &&
    (replaceComposerContextReferences(composer.prompt, () => "").trim().length > 0 ||
      composer.images.length > 0 ||
      composer.files.length > 0)
  );
}

/** Moves all a composer holds, text, attachments, contexts, annotations and review comments, into another's that holds nothing, by the store's mover; into one holding anything, it moves nothing. */
export function moveComposerText(from: ComposerTarget, to: ComposerTarget): void {
  const fromKey = composerKey(from);
  const toKey = composerKey(to);
  if (fromKey === null || toKey === null)
    throw new Error("A project's draft the composer store does not hold has nothing to move.");
  useComposerDraftStore.getState().moveComposerContent(fromKey, toKey);
}

/** Calls `listener` on every change of the composer store. */
export function onDidChangeComposers(listener: () => void): () => void {
  return useComposerDraftStore.subscribe(listener);
}

/**
 * Adds `thread` to the composer of `into` as upstream's side chat's Add to
 * chat does (`SideThreadPane.tsx`): a thread context record the agent reads
 * with `t3_thread_read`, after the message, not at the caret.
 */
export function addThreadToComposer(
  into: { readonly environmentId: string; readonly threadId: string },
  thread: { readonly environmentId: string; readonly threadId: string; readonly title: string },
): void {
  useComposerDraftStore
    .getState()
    .addThreadContexts(
      scopeThreadRef(EnvironmentId.make(into.environmentId), ThreadId.make(into.threadId)),
      [
        threadContextRecord(
          scopeThreadRef(EnvironmentId.make(thread.environmentId), ThreadId.make(thread.threadId)),
          thread.title,
        ),
      ],
      { insertAtCaret: false },
    );
}

/** A server's draft as the syncer is handed it, in the environment the page holds it by. */
interface SyncedDraft {
  readonly environmentId: string;
  readonly draft: ServerDraft;
}

/** What the syncer needs of the page's drafts model (`src/drafts/model.ts`), handed in, since the view reaches none of the shell. */
export interface ServerDraftSource {
  get(): ReadonlyArray<SyncedDraft>;
  subscribe(listener: () => void): () => void;
  /** Whether the environment's drafts have been read, so a draft it does not list is gone. */
  read(environmentId: string): boolean;
  /** Whether the environment's server keeps drafts; undefined while its plugin's `about` is unread. */
  keeps(environmentId: string): boolean | undefined;
  /** Makes a draft by the id the page picked, listing it at once. */
  create(
    environmentId: string,
    id: string,
    draft: Omit<ServerDraft, "id" | "snoozedUntil" | "created">,
  ): Promise<ServerDraft>;
  save(
    environmentId: string,
    id: string,
    change: Partial<SyncedFields & Pick<ServerDraft, "projectId">>,
  ): Promise<ServerDraft>;
  markStarted(environmentId: string, id: string, threadId: string): Promise<void>;
}

/** How long the user's typing pauses before the edit is saved. */
const SAVE_PAUSE_MS = 1000;
/** What the syncer last saw of a server's draft, beside its key (`draftKey`), so a reload takes up where it left off. */
const SEEN_KEY_PREFIX = "pult-shell.server-draft-seen:";

let source: ServerDraftSource | undefined;

interface Synced {
  readonly draftId: DraftId;
  seen: Seen;
  timer?: ReturnType<typeof setTimeout> | undefined;
  /** A save on its way, after which the syncer looks again. */
  saving?: true;
}

/** Each server draft's composer and both sides as last seen, by `draftKey`. */
const synced = new Map<string, Synced>();
/** The drafts whose start is being marked, by `draftKey`, so it is marked once. */
const starting = new Set<string>();
const serverDraftListeners = new Set<() => void>();

const serverKey = ({ environmentId, draft }: SyncedDraft) =>
  draftKey(environmentId, draft.projectId, draft.tags, draft.id);

const seenKeyOf = (key: string) => SEEN_KEY_PREFIX + key.slice(SERVER_DRAFT_KEY_PREFIX.length);

function setSeen(key: string, entry: Synced, seen: Seen): void {
  entry.seen = seen;
  localStorage.setItem(seenKeyOf(key), JSON.stringify(seen));
}

/** The composer's side of a server's draft, in the syncer's fields. */
function localOf(draftId: DraftId, fallback: SyncedFields): SyncedFields | null {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  const composer = store.getComposerDraft(draftId);
  if (session === null || composer === null) return null;
  const provider = composer.activeProvider;
  return {
    message: composer.prompt,
    workspaceStrategy: strategyOf(session),
    modelSelection:
      composer.modelSelectionExplicit === true && provider !== null
        ? (composer.modelSelectionByProvider[provider] ?? fallback.modelSelection)
        : fallback.modelSelection,
    runtimeMode: composer.runtimeMode ?? session.runtimeMode,
    interactionMode: composer.interactionMode ?? session.interactionMode,
  };
}

/** True while the syncer writes to the composer store, whose changes it then does not answer. */
let writing = false;

/** Runs the syncer's own writes to the store, unanswered. */
function written<T>(write: () => T): T {
  const outer = writing;
  writing = true;
  try {
    return write();
  } finally {
    writing = outer;
  }
}

/** Puts the server's fields into the draft's composer. */
function apply(draftId: DraftId, fields: Partial<SyncedFields>): void {
  written(() => applyNow(draftId, fields));
}

function applyNow(draftId: DraftId, fields: Partial<SyncedFields>): void {
  const store = useComposerDraftStore.getState();
  if (fields.message !== undefined) store.setPrompt(draftId, fields.message);
  if (fields.modelSelection !== undefined && fields.modelSelection !== null)
    store.setModelSelection(draftId, fields.modelSelection, {
      explicit: true,
      replaceOptions: true,
    });
  if (fields.runtimeMode !== undefined) store.setRuntimeMode(draftId, fields.runtimeMode);
  if (fields.interactionMode !== undefined)
    store.setInteractionMode(draftId, fields.interactionMode);
  const workspace =
    fields.workspaceStrategy === undefined ? undefined : workspaceOf(fields.workspaceStrategy);
  if (workspace !== undefined) store.setDraftThreadContext(draftId, workspace);
}

/**
 * Moves the draft's composer to the project its server names, which only a
 * page changes (`moveServerDraft`): a project picked here, or on another
 * page; the store clears its branch and worktree with the move. A draft
 * stays on its server's environment: one the composer's environment picker
 * moved to another is moved back, and told.
 */
function followProject({ environmentId, draft }: SyncedDraft, draftId: DraftId): void {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  if (
    session === null ||
    (session.projectId === draft.projectId && session.environmentId === environmentId)
  )
    return;
  if (session.environmentId !== environmentId)
    void import("~/components/ui/toast").then(({ toastManager }) =>
      toastManager.add({
        type: "info",
        title: "A draft stays on its environment",
        description: "Its server keeps it: start a new thread on the other environment instead.",
      }),
    );
  written(() =>
    store.setLogicalProjectDraftThreadId(
      session.logicalProjectKey,
      scopeProjectRef(EnvironmentId.make(environmentId), ProjectId.make(draft.projectId)),
      draftId,
    ),
  );
}

/** Mints the server's draft into the composer store under its key, as the server has it. */
function mint(each: SyncedDraft): DraftId {
  const { environmentId, draft } = each;
  const key = serverKey(each);
  const draftId = newDraftId();
  const fields = syncedOf(draft);
  // Known before the store's first change, which the syncer's other callers may answer.
  localStorage.setItem(key, draftId);
  const entry: Synced = { draftId, seen: { server: fields, local: fields } };
  synced.set(key, entry);
  written(() =>
    useComposerDraftStore.getState().setLogicalProjectDraftThreadId(
      key,
      scopeProjectRef(EnvironmentId.make(environmentId), ProjectId.make(draft.projectId)),
      draftId,
      // Its thread is created on the draft's environment: load balancing never moves it.
      {
        threadId: newThreadId(),
        environmentSelection: "manual",
        createdAt: draft.created,
        runtimeMode: draft.runtimeMode,
        interactionMode: draft.interactionMode,
      },
    ),
  );
  apply(draftId, fields);
  setSeen(key, entry, { server: fields, local: localOf(draftId, fields) ?? fields });
  return draftId;
}

/** Saves the user's edits of a draft since the last save, after a pause in typing; and takes the server's changes to what the user left alone. */
function step(each: SyncedDraft, typed: boolean): void {
  const key = serverKey(each);
  const entry = synced.get(key);
  // A save on its way looks again once it is through.
  if (entry === undefined || entry.saving) return;
  followProject(each, entry.draftId);
  const server = syncedOf(each.draft);
  const local = localOf(entry.draftId, server);
  if (local === null) return;
  const { take, save } = reconcile(server, local, entry.seen);
  if (Object.keys(take).length > 0) {
    apply(entry.draftId, take);
    setSeen(key, entry, afterTake(entry.seen, take, localOf(entry.draftId, server) ?? local));
  }
  clearTimeout(entry.timer);
  entry.timer = undefined;
  if (Object.keys(save).length === 0) return;
  const run = () => {
    entry.timer = undefined;
    const current =
      source?.get().find((candidate) => serverKey(candidate) === key)?.draft ?? each.draft;
    const sent = localOf(entry.draftId, syncedOf(current));
    if (source === undefined || sent === null) return;
    const change = reconcile(syncedOf(current), sent, entry.seen).save;
    if (Object.keys(change).length === 0) return;
    entry.saving = true;
    source
      .save(each.environmentId, current.id, change)
      .then(
        (saved) => setSeen(key, entry, afterSave(entry.seen, syncedOf(saved), change, sent)),
        (error: unknown) =>
          // Kept in the composer, and saved again on the next change of either side (a reconnect reads the drafts again).
          console.warn(
            `[pult-shell] could not save the draft ${current.id}: ${error instanceof Error ? error.message : String(error)}`,
          ),
      )
      .finally(() => {
        delete entry.saving;
        // What was typed while the save was on its way.
        syncAll(true);
      });
  };
  if (typed) entry.timer = setTimeout(run, SAVE_PAUSE_MS);
  else run();
}

/** The composer's draft of a server's draft: the syncer's, else one this page minted before a reload, with what it last saw. */
function heldServerDraft(each: SyncedDraft): DraftId | null {
  const key = serverKey(each);
  const known = synced.get(key)?.draftId;
  if (known !== undefined) return known;
  const draftId = localStorage.getItem(key) as DraftId | null;
  if (draftId === null || useComposerDraftStore.getState().getDraftSession(draftId) === null)
    return null;
  const kept = localStorage.getItem(seenKeyOf(key));
  const fields = syncedOf(each.draft);
  const seen = kept === null ? { server: fields, local: fields } : (JSON.parse(kept) as Seen);
  synced.set(key, { draftId, seen });
  return draftId;
}

/** Marks a draft whose send created its thread started, once; the server then lists it no more. */
function markIfSent(each: SyncedDraft, draftId: DraftId): boolean {
  const thread = useComposerDraftStore.getState().getPromotedDraftRedirect(draftId);
  if (thread === null) return false;
  const key = serverKey(each);
  const entry = synced.get(key);
  // Its text went with the send: no save follows it.
  clearTimeout(entry?.timer);
  if (entry !== undefined) entry.timer = undefined;
  if (source !== undefined && !starting.has(key)) {
    starting.add(key);
    source.markStarted(each.environmentId, each.draft.id, thread.threadId).then(
      () => forget(key),
      (error: unknown) => {
        starting.delete(key);
        console.warn(
          `[pult-shell] could not mark the draft ${each.draft.id} started as ${thread.threadId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
  }
  return true;
}

function forget(key: string): void {
  const entry = synced.get(key);
  clearTimeout(entry?.timer);
  synced.delete(key);
  starting.delete(key);
  localStorage.removeItem(key);
  localStorage.removeItem(seenKeyOf(key));
}

/** Every server draft the composer store holds or should: minted where missing, synced where held, its start marked once sent, and a draft its server no longer lists dropped. */
function syncAll(typed: boolean): void {
  if (source === undefined || writing) return;
  written(() => syncNow(typed));
  for (const listener of serverDraftListeners) listener();
}

function syncNow(typed: boolean): void {
  if (source === undefined) return;
  const listed = source.get();
  const keys = new Set(listed.map(serverKey));
  for (const each of listed) {
    const draftId = heldServerDraft(each);
    if (draftId !== null && markIfSent(each, draftId)) continue;
    const session =
      draftId === null ? null : useComposerDraftStore.getState().getDraftSession(draftId);
    // A send on its way is left alone until it creates the thread or fails.
    if (session?.promotedTo != null) continue;
    if (draftId === null) mint(each);
    else step(each, typed);
  }
  // A draft discarded, deleted or started elsewhere leaves this page too, but one being sent here.
  for (let index = localStorage.length - 1; index >= 0; index--) {
    const key = localStorage.key(index);
    if (key === null || !key.startsWith(SERVER_DRAFT_KEY_PREFIX) || keys.has(key)) continue;
    const environmentId = key.slice(SERVER_DRAFT_KEY_PREFIX.length).split("/")[0] ?? "";
    if (!source.read(environmentId)) continue;
    const draftId = localStorage.getItem(key) as DraftId;
    const store = useComposerDraftStore.getState();
    if (store.getDraftSession(draftId)?.promotedTo != null) continue;
    if (store.getPromotedDraftRedirect(draftId) === null && store.getDraftSession(draftId) !== null)
      store.clearDraftThread(draftId);
    forget(key);
  }
}

/**
 * Keeps each server's draft (monore `pult/tasks/thread-drafts.task`) in the
 * composer store, the editing buffer, which is not patched: minted under a
 * key of its own by its environment and id, as a tagged draft is; the user's
 * edits saved after a pause in typing, the last save winning; the server's
 * changes taken into what the page left alone; marked started with its
 * thread once its send created it; dropped once its server lists it no more.
 */
export function syncServerDrafts(drafts: ServerDraftSource): void {
  source = drafts;
  drafts.subscribe(() => syncAll(false));
  // A change of no server draft's entries (a keystroke in a thread's composer) is left unanswered.
  useComposerDraftStore.subscribe((state, previous) => {
    if (touchesAny(state, previous, syncedDraftIds())) syncAll(true);
  });
  syncAll(false);
}

function* syncedDraftIds(): Generator<string> {
  for (const entry of synced.values()) yield entry.draftId;
}

/** The composer's draft of the server's draft `id`, minted now if the page knows the draft; null while it does not. */
export function serverComposerDraft(environmentId: string, id: string): DraftId | null {
  const each = source
    ?.get()
    .find((candidate) => candidate.environmentId === environmentId && candidate.draft.id === id);
  if (each === undefined) return null;
  return heldServerDraft(each) ?? written(() => mint(each));
}

/** Whether the server's draft `id` is gone: its environment's drafts read, and it not among them. */
export function serverDraftGone(environmentId: string, id: string): boolean {
  return (
    source !== undefined &&
    source.read(environmentId) &&
    !source.get().some((each) => each.environmentId === environmentId && each.draft.id === id)
  );
}

const listedDraft = (environmentId: string, id: string) =>
  source?.get().find((each) => each.environmentId === environmentId && each.draft.id === id)?.draft;

const titles = new Map<string, ShellValue<string | null>>();

/** The title of the server's draft `id` as the page last read it, which its thread takes (`ShellComposerOptions.creationTitle`), null for none (New Thread's); the same value for the same draft. */
export function serverDraftTitle(environmentId: string, id: string): ShellValue<string | null> {
  const key = `${environmentId}/${id}`;
  let title = titles.get(key);
  if (title === undefined) {
    title = {
      get: () => listedDraft(environmentId, id)?.title || null,
      subscribe: (listener) => source?.subscribe(listener) ?? (() => {}),
    };
    titles.set(key, title);
  }
  return title;
}

const modes = new Map<string, ShellValue<ProviderInteractionMode>>();

/** The interaction mode of the server's draft `id`, which its thread starts in (`ShellComposerOptions.creationInteractionMode`), a plan draft's plan: upstream's composer offers no choice of it. */
export function serverDraftInteractionMode(
  environmentId: string,
  id: string,
): ShellValue<ProviderInteractionMode> {
  const key = `${environmentId}/${id}`;
  let mode = modes.get(key);
  if (mode === undefined) {
    mode = {
      get: () => listedDraft(environmentId, id)?.interactionMode ?? "default",
      subscribe: (listener) => source?.subscribe(listener) ?? (() => {}),
    };
    modes.set(key, mode);
  }
  return mode;
}

/**
 * The project's newest server draft not snoozed and holding no text, its
 * server's and its composer's alike, nor being sent, for New Thread to open;
 * null for none (`newestEmpty`).
 */
export function emptyServerDraft(environmentId: string, projectId: string): string | null {
  const store = useComposerDraftStore.getState();
  const listed = (source?.get() ?? []).filter((each) => each.environmentId === environmentId);
  return newestEmpty(
    listed.map(({ draft }) => draft),
    projectId,
    Date.now(),
    (draft) => {
      const each = listed.find((candidate) => candidate.draft.id === draft.id);
      const draftId = each === undefined ? null : heldServerDraft(each);
      if (draftId === null) return false;
      const composer = store.getComposerDraft(draftId);
      return (
        store.getDraftSession(draftId)?.promotedTo != null ||
        (composer !== null && composerDraftHasUserContent(composer))
      );
    },
  );
}

/** Resolves once the environment's drafts have been read, at once if they have; refused where its server keeps none. */
function draftsKept(environmentId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (source === undefined) throw new Error("The syncer has not started.");
    const read = source;
    const settled = () => {
      if (read.read(environmentId)) resolve();
      else if (read.keeps(environmentId) === false)
        reject(new Error("This environment's server keeps no drafts of new threads."));
      else return false;
      return true;
    };
    if (settled()) return;
    const stop = read.subscribe(() => {
      if (settled()) stop();
    });
  });
}

const adopting = new Map<DraftId, Promise<string>>();
/** The server's draft each adopted draft became, by its draft id, known before its server answers. */
const adopted = new Map<DraftId, string>();

/** The server's draft id the project's own draft `draftId` became (`adoptDraft`), if it did. */
export const adoptedAs = (draftId: DraftId): string | undefined => adopted.get(draftId);

/**
 * Makes the project's own draft `draftId`, which upstream's new-thread
 * handler minted with its defaults (New Thread, or a new thread the view
 * went to), a server's draft: the server keeps it by an id the page picks,
 * untitled, in the default mode, with what the composer holds, and once it
 * has it the composer's draft is kept under the server's draft's key, its
 * text and attachments with it, so no page shows upstream's own draft.
 * Answers the server's draft's id, once for each draft; until the server
 * answers, the draft stays the project's own, so a send meanwhile is its
 * promotion and a page closed meanwhile keeps it; refused, it stays so.
 */
export function adoptDraft(environmentId: string, draftId: DraftId): Promise<string> {
  const known = adopting.get(draftId);
  if (known !== undefined) return known;
  const adoption = draftsKept(environmentId).then(async () => {
    if (source === undefined) throw new Error("The syncer has not started.");
    const store = useComposerDraftStore.getState();
    const session = store.getDraftSession(draftId);
    if (session === null || isTaggedDraft(session))
      throw new Error(`The draft ${draftId} is no project's own draft.`);
    const id = randomUUID();
    const key = draftKey(environmentId, session.projectId, undefined, id);
    const ownKey = draftKey(environmentId, session.projectId);
    // Its thread is created on the draft's environment: load balancing never moves it. In the default mode, as upstream's send starts it, whatever mode the handler carried from the thread before.
    written(() => {
      store.setDraftThreadContext(draftId, {
        environmentSelection: "manual",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      });
      store.setInteractionMode(draftId, DEFAULT_PROVIDER_INTERACTION_MODE);
    });
    const fields = localOf(draftId, {
      message: "",
      workspaceStrategy: null,
      modelSelection: null,
      runtimeMode: session.runtimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    });
    if (fields === null) throw new Error(`The composer store holds no draft ${draftId}.`);
    // Known to the syncer before its server lists it, so it never mints a second; in the page's storage only once the server has it.
    const entry: Synced = { draftId, seen: { server: fields, local: fields } };
    synced.set(key, entry);
    try {
      await source.create(environmentId, id, {
        title: "",
        projectId: session.projectId,
        tags: [],
        ...fields,
      });
    } catch (error) {
      synced.delete(key);
      throw error;
    }
    // Sent meanwhile, it is its thread's: the syncer marks the server's draft started (`markIfSent`), and a re-key would undo its promotion.
    if (
      store.getDraftSession(draftId)?.promotedTo != null ||
      store.getPromotedDraftRedirect(draftId) !== null
    )
      return id;
    written(() =>
      useComposerDraftStore
        .getState()
        .setLogicalProjectDraftThreadId(
          key,
          scopeProjectRef(EnvironmentId.make(environmentId), session.projectId),
          draftId,
        ),
    );
    localStorage.setItem(key, draftId);
    setSeen(key, entry, entry.seen);
    if (localStorage.getItem(ownKey) === draftId) localStorage.removeItem(ownKey);
    adopted.set(draftId, id);
    return id;
  });
  adopting.set(draftId, adoption);
  void adoption.catch(() => adopting.delete(draftId));
  return adoption;
}

/**
 * Moves the server's draft `id` to the project picked on its tab
 * (`ShellComposerOptions.moveDraft`): its server keeps its project, and the
 * syncer moves its composer there (`followProject`). A draft stays on its
 * environment's server: a project of another environment is refused.
 */
export async function moveServerDraft(
  environmentId: string,
  id: string,
  project: { readonly environmentId: string; readonly projectId: string },
): Promise<void> {
  if (source === undefined) throw new Error("The syncer has not started.");
  if (project.environmentId !== environmentId)
    throw new Error(
      "A draft stays on its environment's server: pick a project of the same environment.",
    );
  await source.save(environmentId, id, { projectId: project.projectId });
}

/** Calls `listener` after each pass of the syncer. */
export function onDidSyncServerDrafts(listener: () => void): () => void {
  serverDraftListeners.add(listener);
  return () => serverDraftListeners.delete(listener);
}
