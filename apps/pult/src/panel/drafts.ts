import type { ProjectDraft } from "../../view/drafts.ts";
import { type EnvironmentDraft, serverDrafts } from "../drafts/model.ts";
import { hiddenProjects, isHiddenProject } from "../stars/hidden.ts";

export type { ProjectDraft };

type Source = typeof import("../../view/drafts.ts");

let source: Promise<Source> | undefined;

/**
 * One of the thread view's composer lists (`view/drafts.ts`) for
 * `useSyncExternalStore`, loaded on the first subscriber without the rest
 * of the view, and `initial` until then.
 */
function lazyList<T>(
  initial: T,
  pick: (module: Source) => { get(): T; subscribe(listener: () => void): () => void },
) {
  let value = initial;
  const listeners = new Set<() => void>();
  let loading: Promise<void> | undefined;
  return {
    get: () => value,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      loading ??= (source ??= import("../../view/drafts.ts")).then((module) => {
        const list = pick(module);
        const update = () => {
          value = list.get();
          for (const each of listeners) each();
        };
        list.subscribe(update);
        update();
      });
      return () => listeners.delete(listener);
    },
  };
}

/** The tagged drafts written in, which the composer store holds: none has a card (`hasNoDraftCard`), but Inbox's list carries them, which the Stars read for a channel's draft being written (`src/stars/syncing.ts`). */
const localDrafts = lazyList<ReadonlyArray<ProjectDraft>>([], (module) => module.projectDrafts);

/** Whether `draft` is of a Star's project, whose draft is the Star's own (`src/stars/`) and has no card. */
export function isStarDraft(draft: Pick<ProjectDraft, "environmentId" | "projectId">): boolean {
  return isHiddenProject(draft.environmentId, draft.projectId);
}

/** Whether `draft` gets no card: a tagged one, a Star's, or any of an environment whose hidden projects are not known yet, so a Star's draft never flashes as one; a server's always has one, a Star's project's too, since a Star prepares its drafts there by default. */
export function hasNoDraftCard(
  draft: Pick<ProjectDraft, "environmentId" | "projectId" | "tags" | "draft">,
): boolean {
  if (draft.draft !== undefined) return false;
  return (
    draft.tags !== undefined ||
    hiddenProjects(draft.environmentId) === undefined ||
    isStarDraft(draft)
  );
}

/** A server's draft as its card shows it: its title for a preview. */
const cardOf = ({ environmentId, draft }: EnvironmentDraft): ProjectDraft => ({
  environmentId,
  projectId: draft.projectId,
  draft: draft.id,
  preview: draft.title,
  createdAt: draft.created,
  snoozedUntil: draft.snoozedUntil,
});

const isSnoozed = (draft: ProjectDraft, now: number) =>
  draft.snoozedUntil != null && Date.parse(draft.snoozedUntil) > now;

/**
 * Inbox's draft cards, the servers' not snoozed, beside the tagged drafts
 * written in, which have none (`hasNoDraftCard`), newest first (upstream's
 * own draft of a project has none: it becomes a server's, `adoptDraft`), and Snoozed's, the servers' snoozed, each for
 * `useSyncExternalStore`; read again at the next snooze's end, when that
 * draft returns to Inbox.
 */
function draftLists() {
  let inbox: ReadonlyArray<ProjectDraft> = [];
  let snoozed: ReadonlyArray<ProjectDraft> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  let following: (() => void) | undefined;
  const update = () => {
    const now = Date.now();
    // A snooze that ended leaves no trace on the card back in Inbox.
    const server = serverDrafts
      .get()
      .map(cardOf)
      .map((draft) => (isSnoozed(draft, now) ? draft : { ...draft, snoozedUntil: null }));
    const nextInbox = [
      ...server.filter((draft) => !isSnoozed(draft, now)),
      ...localDrafts.get(),
    ].toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));
    const nextSnoozed = server
      .filter((draft) => isSnoozed(draft, now))
      .toSorted((left, right) => (left.snoozedUntil ?? "").localeCompare(right.snoozedUntil ?? ""));
    clearTimeout(timer);
    const next = nextSnoozed[0]?.snoozedUntil;
    // A timer stops while the machine sleeps, so the clock is looked at at least once a minute.
    if (next != null) timer = setTimeout(update, Math.min(Date.parse(next) - now + 50, 60_000));
    if (JSON.stringify([nextInbox, nextSnoozed]) === JSON.stringify([inbox, snoozed])) return;
    inbox = nextInbox;
    snoozed = nextSnoozed;
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    if (following === undefined) {
      const stops = [localDrafts.subscribe(update), serverDrafts.subscribe(update)];
      following = () => {
        for (const stop of stops) stop();
      };
      update();
    }
    return () => listeners.delete(listener);
  };
  return {
    inbox: { get: () => inbox, subscribe },
    snoozed: { get: () => snoozed, subscribe },
  };
}

const lists = draftLists();

/** The drafts for Inbox's draft cards, the servers' not snoozed, with the tagged ones written in, which have none. */
export const projectDrafts = lists.inbox;

/** The servers' drafts snoozed, for Snoozed's cards, the soonest back first. */
export const snoozedDrafts = lists.snoozed;

/** The threads whose composer holds an unsent message, by the panel's `keyOf`, for their cards' mark. */
export const threadsWithUnsentMessages = lazyList<ReadonlySet<string>>(
  new Set(),
  (module) => module.threadsWithUnsentMessages,
);
