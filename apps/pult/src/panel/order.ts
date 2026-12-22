import type { ProjectDraft } from "../../view/drafts.ts";
import {
  scopedKey,
  type SettledFrontier,
  type ShelfName,
  type ShellThread,
} from "../threads/store.ts";

/** The Pult tab's shelves, every one closable, in the panel's default order. */
export const PANEL_SHELVES = [
  "stars",
  "explorer",
  "sourceControl",
  "inbox",
  "channels",
  "working",
  "snoozed",
  "limits",
  "settled",
] as const;

export type PanelShelf = (typeof PANEL_SHELVES)[number];

export type ShelfGroup = "top" | "bottom";

/** The panel's order, with closed shelves keeping their place in their group, and the open shelf it draws alone, if any. */
export interface ShelfOrder<Name extends string = PanelShelf> {
  readonly top: ReadonlyArray<Name>;
  readonly bottom: ReadonlyArray<Name>;
  readonly closed: ReadonlyArray<Name>;
  readonly maximized: Name | null;
}

/** The shelves of the threads' and the limits' status, which sit in the bottom group by default. */
const STATUS_SHELVES: ReadonlyArray<PanelShelf> = ["working", "snoozed", "limits"];

/**
 * Move the status shelves still in the top group to the bottom group's end,
 * in their order; the rest of `order`, closed shelves included, stays as it is.
 */
export function dockStatusShelves(order: ShelfOrder): ShelfOrder {
  const moving = STATUS_SHELVES.filter((shelf) => order.top.includes(shelf));
  return {
    ...order,
    top: order.top.filter((shelf) => !moving.includes(shelf)),
    bottom: [...order.bottom, ...moving],
  };
}

/** Source Control, in the top group, starts closed in the tray. */
export const DEFAULT_SHELF_ORDER: ShelfOrder = dockStatusShelves({
  top: PANEL_SHELVES,
  bottom: [],
  closed: ["sourceControl"],
  maximized: null,
});

/** An order kept before Source Control was a shelf (v4 and earlier), which `parseShelfOrder` gave it at its default place: closed there, as in the default. */
export function addSourceControl(order: ShelfOrder): ShelfOrder {
  return closeIn(order, "sourceControl");
}

/** Opens `shelf`, or asks it into view while it is open: either way another shelf maximized is minimized. */
export function openIn<Name extends string>(
  order: ShelfOrder<Name>,
  shelf: Name,
): ShelfOrder<Name> {
  const minimized =
    order.maximized === null || order.maximized === shelf ? order : { ...order, maximized: null };
  if (!minimized.closed.includes(shelf)) return minimized;
  return { ...minimized, closed: minimized.closed.filter((each) => each !== shelf) };
}

/** Closes `shelf`; the maximized one closed, the others return. */
export function closeIn<Name extends string>(
  order: ShelfOrder<Name>,
  shelf: Name,
): ShelfOrder<Name> {
  if (order.closed.includes(shelf)) return order;
  return {
    ...order,
    closed: [...order.closed, shelf],
    maximized: order.maximized === shelf ? null : order.maximized,
  };
}

/** Draws the open `shelf` alone over the panel's shelves, or with null the panel as it was. */
export function maximizeIn<Name extends string>(
  order: ShelfOrder<Name>,
  shelf: Name | null,
): ShelfOrder<Name> {
  if (shelf !== null && order.closed.includes(shelf))
    throw new Error(`Pult: maximizing the closed shelf ${shelf}.`);
  return order.maximized === shelf ? order : { ...order, maximized: shelf };
}

export function openShelves<Name extends string>(
  order: ShelfOrder<Name>,
  group: ShelfGroup,
): Name[] {
  return order[group].filter((shelf) => !order.closed.includes(shelf));
}

export function closedShelves<Name extends string>(order: ShelfOrder<Name>): Name[] {
  return [...order.top, ...order.bottom].filter((shelf) => order.closed.includes(shelf));
}

export function groupOf<Name extends string>(order: ShelfOrder<Name>, shelf: Name): ShelfGroup {
  return order.top.includes(shelf) ? "top" : "bottom";
}

/** Move relative to a shelf in the destination group, or append when there is no anchor. */
export function moveIn<Name extends string>(
  order: ShelfOrder<Name>,
  shelf: Name,
  group: ShelfGroup,
  anchor: Name | null = null,
  after = false,
): ShelfOrder<Name> {
  if (anchor === shelf) return order;
  const source = groupOf(order, shelf);
  const rest = order[group].filter((each) => each !== shelf);
  const at = anchor === null ? rest.length : rest.indexOf(anchor) + Number(after);
  if (source === group && order[group][at] === shelf) return order;
  return {
    ...order,
    [source]: order[source].filter((each) => each !== shelf),
    [group]: rest.toSpliced(at, 0, shelf),
  };
}

/**
 * Read the current or a preceding storage format, a shelf it lacks
 * (one added since it was saved) at its default place in the top group, the
 * default one: after the nearest shelf before it in `names`, the default
 * order, that the top group holds, else first. An order saved before
 * shelves maximized (the left panel's v3) has none maximized.
 */
export function parseShelfOrder<Name extends string>(
  stored: unknown,
  names: ReadonlyArray<Name>,
): ShelfOrder<Name> | null {
  if (typeof stored !== "object" || stored === null) return null;
  const { top, bottom, open, closed, maximized = null } = stored as Record<string, unknown>;
  if (!Array.isArray(closed)) return null;
  const groups =
    Array.isArray(top) && Array.isArray(bottom)
      ? { top, bottom }
      : Array.isArray(open)
        ? { top: [...open, ...closed], bottom: [] }
        : null;
  if (groups === null) return null;
  const all: unknown[] = [...groups.top, ...groups.bottom];
  const valid =
    all.length > 0 &&
    new Set(all).size === all.length &&
    all.every((shelf) => names.includes(shelf as Name)) &&
    new Set(closed).size === closed.length &&
    closed.every((shelf) => all.includes(shelf)) &&
    (maximized === null || (all.includes(maximized) && !closed.includes(maximized)));
  if (!valid) return null;
  const order = { top: [...(groups.top as Name[])], bottom: [...(groups.bottom as Name[])] };
  for (const [index, shelf] of names.entries()) {
    if (order.top.includes(shelf) || order.bottom.includes(shelf)) continue;
    const before = names.slice(0, index).findLast((each) => order.top.includes(each));
    order.top.splice(before === undefined ? 0 : order.top.indexOf(before) + 1, 0, shelf);
  }
  return { ...order, closed: closed as Name[], maximized: maximized as Name | null };
}

/** Upstream's settled tail: this many settled threads at first, then a page more per click. */
export const SETTLED_TAIL_INITIAL_COUNT = 10;
export const SETTLED_TAIL_PAGE_COUNT = 25;

/** A thread's identity across environments (`scopedKey`), which the selection and the panel's maps go by. */
export const keyOf = (thread: Pick<ShellThread, "environmentId" | "id">) =>
  scopedKey(thread.environmentId, thread.id);

/** A draft card's key, beside the threads' in the selection's snapshot. */
export const draftKey = (draft: Pick<ProjectDraft, "environmentId" | "projectId" | "draft">) =>
  `draft:${scopedKey(draft.environmentId, draft.projectId)}${draft.draft === undefined ? "" : `/${draft.draft}`}`;

export const environmentKey = (environmentId: string) => `environment:${environmentId}`;

/** A Star's square's key, beside the threads' in the selection's snapshot. */
export const starKey = (starId: string) => `star:${starId}`;

/** An extension's row on a shelf, as the panel's order reads it (`src/extensions/ui.ts`). */
export interface ExtensionRowRef {
  readonly environmentId: string;
  readonly extension: string;
  readonly key: string;
  readonly shelf: "inbox" | "channels" | "working" | "snoozed" | "settled";
  /** Drawn in Inbox too, beside its own shelf (a channel's with a message newer than the user's look). */
  readonly inbox: boolean;
  /** Its status's time, which Settled orders its rows by (`settledRows`); null where it has none. */
  readonly at: string | null;
}

export const extensionRowKey = (
  row: Pick<ExtensionRowRef, "environmentId" | "extension" | "key">,
) => `extension:${JSON.stringify([row.environmentId, row.extension, row.key])}`;

/** A secret's row: its thread, in its environment, and its card's turn item (`src/secrets/secrets.ts`). */
export interface SecretRef {
  readonly environmentId: string;
  readonly threadId: string;
  readonly id: string;
}

/** A secret's row's key, beside the cards' in the jump hints. */
export const secretKey = (secret: SecretRef) =>
  `secret:${secret.environmentId}/${secret.threadId}/${secret.id}`;

/** What the panel's order needs of a thread. */
type ThreadRef = Pick<ShellThread, "environmentId" | "id" | "shelf" | "settledAt" | "ageFrom">;

/** What the Files shelf needs of a file's URI. */
export interface FileRef {
  readonly scheme: string;
  readonly authority: string;
  toString(): string;
}

/** A row of the Files shelf's Opened files: an environment, or an open file, `nested` under its environment's row. */
export type ExplorerEntry<File extends FileRef> =
  | { readonly kind: "environment"; readonly key: string; readonly environmentId: string }
  | { readonly kind: "file"; readonly key: string; readonly file: File; readonly nested: boolean };

/**
 * The Files shelf's Opened files: each environment's row, its open files
 * nested under it, then the files of no held environment. With one
 * environment held it has no row, and its files are not nested, as the
 * header, "Files", names no environment.
 */
export function explorerEntries<File extends FileRef>(
  environmentIds: ReadonlyArray<string>,
  files: ReadonlyArray<File>,
): ExplorerEntry<File>[] {
  const ofEnvironment = (file: File, environmentId: string) =>
    file.scheme === "pult" && file.authority.toLowerCase() === environmentId.toLowerCase();
  const fileEntry = (file: File, nested: boolean): ExplorerEntry<File> => ({
    kind: "file",
    key: file.toString(),
    file,
    nested,
  });
  const several = environmentIds.length > 1;
  return [
    ...environmentIds.flatMap((environmentId) => [
      ...(several
        ? [{ kind: "environment" as const, key: environmentKey(environmentId), environmentId }]
        : []),
      ...files
        .filter((file) => ofEnvironment(file, environmentId))
        .map((file) => fileEntry(file, several)),
    ]),
    ...files
      .filter((file) => !environmentIds.some((environmentId) => ofEnvironment(file, environmentId)))
      .map((file) => fileEntry(file, false)),
  ];
}

/**
 * Inbox's draft cards: the drafts of held environments with something in
 * them, newest first, and the `selected` one even while empty, first; none
 * of a Star's project (`isStars`), whose draft is the Star's own. A server's
 * draft selected is listed only as its server lists it (snoozed, it is
 * Snoozed's).
 */
export function draftCards(
  drafts: ReadonlyArray<ProjectDraft>,
  selected: Pick<ProjectDraft, "environmentId" | "projectId" | "draft"> | undefined,
  environmentIds: ReadonlySet<string>,
  isStars: (draft: Pick<ProjectDraft, "environmentId" | "projectId">) => boolean = () => false,
): ReadonlyArray<ProjectDraft> {
  const held = drafts.filter((draft) => environmentIds.has(draft.environmentId) && !isStars(draft));
  if (
    selected === undefined ||
    selected.draft !== undefined ||
    !environmentIds.has(selected.environmentId)
  )
    return held;
  if (held.some((draft) => draftKey(draft) === draftKey(selected))) return held;
  return [
    {
      environmentId: selected.environmentId,
      projectId: selected.projectId,
      preview: "",
      createdAt: "",
    },
    ...held,
  ];
}

/**
 * The Settled shelf's rows, top to bottom, which the panel draws and jumps to: its extensions' rows
 * (the settled asks') and its threads in one order, newest first (`pult/decisions`, `inbox-rows`), a
 * thread by its settlement, else its last activity (`ageFrom`), the threads in the store's order,
 * a row by its status's time, after a thread of the same time; a row with no time above them, as
 * published. A row older than the shelf's frontier waits for the older pages to reach it, since a
 * thread not read yet could sort above it, so a page read adds rows below those shown. Then the
 * tail: the first `settledCount` rows, and the selected thread even when it lies beyond.
 */
export function settledRows<File extends FileRef, Thread extends ThreadRef>(
  panel: Pick<
    PanelRows<File, Thread>,
    "extensions" | "threads" | "environmentIds" | "selection" | "settledCount" | "settledFrontier"
  >,
): JumpTarget<File, Thread>[] {
  const frontier = panel.settledFrontier;
  const millis = (at: string | null) => (at === null ? 0 : Date.parse(at) || 0);
  const threads =
    panel.environmentIds.length === 0
      ? []
      : panel.threads.filter((thread) => thread.shelf === "settled");
  // As upstream's `isListedSettledThread`: the frontier's settle time, then its id, as the server pages.
  const listedThread = (thread: Thread) =>
    frontier === null ||
    thread.settledAt === null ||
    !(
      thread.settledAt < frontier.settledAt ||
      (frontier.threadId !== undefined &&
        thread.settledAt === frontier.settledAt &&
        thread.id > frontier.threadId)
    );
  const threadTarget = (thread: Thread): JumpTarget<File, Thread> => ({
    kind: "thread",
    key: keyOf(thread),
    thread,
  });
  const rowTarget = (row: ExtensionRowRef): JumpTarget<File, Thread> => ({
    kind: "extension",
    key: extensionRowKey(row),
    row,
  });
  // A row sorts after the threads of its time, so at a frontier with an id, which unread threads of that time lie below, it waits.
  const listedRow = (at: number) =>
    frontier === null ||
    at > millis(frontier.settledAt) ||
    (at === millis(frontier.settledAt) && frontier.threadId === undefined);
  const rows = panel.extensions.filter((row) => row.shelf === "settled");
  const timed = rows
    .filter((row) => row.at !== null && listedRow(millis(row.at)))
    .toSorted((left, right) => millis(right.at) - millis(left.at));
  const merged = rows.filter((row) => row.at === null).map(rowTarget);
  let next = 0;
  for (const thread of threads.filter(listedThread)) {
    while (next < timed.length && millis(timed[next]!.at) > millis(thread.ageFrom))
      merged.push(rowTarget(timed[next++]!));
    merged.push(threadTarget(thread));
  }
  merged.push(...timed.slice(next).map(rowTarget));
  const visible = merged.slice(0, panel.settledCount);
  if (!visible.some((row) => row.key === panel.selection)) {
    const selected = threads.find((thread) => keyOf(thread) === panel.selection);
    if (selected !== undefined) visible.push(threadTarget(selected));
  }
  return visible;
}

/** A row of the left panel that Cmd+1 to Cmd+9 reach: a Star's square, an open file of the Explorer shelf, a draft card, a secret's row, an extension's row or a thread card. */
export type JumpTarget<File extends FileRef, Thread extends ThreadRef = ShellThread> =
  | { readonly kind: "star"; readonly key: string; readonly starId: string }
  | { readonly kind: "file"; readonly key: string; readonly file: File }
  | { readonly kind: "draft"; readonly key: string; readonly draft: ProjectDraft }
  | { readonly kind: "secret"; readonly key: string; readonly secret: SecretRef }
  | { readonly kind: "extension"; readonly key: string; readonly row: ExtensionRowRef }
  | { readonly kind: "thread"; readonly key: string; readonly thread: Thread };

/** What the panel shows, as `jumpTargets` reads it. */
export interface PanelRows<File extends FileRef, Thread extends ThreadRef = ShellThread> {
  /** The Stars' squares, by their Stars' ids; none while Show Star is off. */
  readonly stars: ReadonlyArray<string>;
  readonly environmentIds: ReadonlyArray<string>;
  /** The Explorer shelf's open files. */
  readonly files: ReadonlyArray<File>;
  /** Inbox's draft cards (`draftCards`). */
  readonly drafts: ReadonlyArray<ProjectDraft>;
  /** The secrets' rows, in the model's order, all in Inbox (`src/secrets/`). */
  readonly secrets: ReadonlyArray<SecretRef>;
  /** Extensions' rows (an ask's among them), each on its shelf before its threads, by extension then as published. */
  readonly extensions: ReadonlyArray<ExtensionRowRef>;
  /** The store's threads, in its order. */
  readonly threads: ReadonlyArray<Thread>;
  /** The key of the selected card: a thread's, its root's for a subagent, or a draft's. */
  readonly selection: string | undefined;
  /** The open shelves, in the panel's order; a closed one's rows none is reached. */
  readonly open: ReadonlyArray<PanelShelf>;
  /** How many rows the settled shelf's tail shows. */
  readonly settledCount: number;
  /** Where the Settled shelf stops listing while older pages are unread (`settledRows`). */
  readonly settledFrontier: SettledFrontier | null;
}

/**
 * The panel's rows Cmd+1 to Cmd+9 reach, top to bottom as the panel shows
 * them (`PanelView.tsx`), as upstream's sidebar jumps reach its visible
 * rows: shelf by shelf in the open shelves' order, a closed shelf reaching
 * none; the Stars' squares, the Explorer shelf's open files, its environments'
 * rows left out, Inbox's rows (`inboxRows`), the extensions' rows then the cards
 * of the Working and Snoozed shelves', and the Settled shelf's (`settledRows`),
 * the threads none while no environment is held.
 * The Source Control and Limits shelves' rows are none: they select nothing.
 */
export function jumpTargets<File extends FileRef, Thread extends ThreadRef>(
  panel: PanelRows<File, Thread>,
): JumpTarget<File, Thread>[] {
  const on = (...shelves: ReadonlyArray<ShelfName>) =>
    panel.environmentIds.length === 0
      ? []
      : panel.threads.filter((thread) => thread.shelf !== null && shelves.includes(thread.shelf));
  const threadTarget = (thread: Thread): JumpTarget<File, Thread> => ({
    kind: "thread",
    key: keyOf(thread),
    thread,
  });
  const extensionsOn = (shelf: ExtensionRowRef["shelf"]) =>
    extensionRowsOn<File, Thread>(panel.extensions, shelf);
  const rows = (shelf: PanelShelf): JumpTarget<File, Thread>[] => {
    switch (shelf) {
      case "stars":
        return panel.stars.map((starId) => ({ kind: "star", key: starKey(starId), starId }));
      case "explorer":
        return explorerEntries(panel.environmentIds, panel.files).flatMap(
          (entry): JumpTarget<File, Thread>[] =>
            entry.kind === "file" ? [{ kind: "file", key: entry.key, file: entry.file }] : [],
        );
      case "inbox":
        return inboxRows(panel);
      case "channels":
        return extensionsOn("channels");
      case "working":
      case "snoozed":
        return [...extensionsOn(shelf), ...on(shelf).map(threadTarget)];
      case "settled":
        return settledRows(panel);
      case "sourceControl":
      case "limits":
        return [];
    }
  };
  // A row drawn on two shelves (a channel's in Inbox) is reached where it comes first.
  const reached = new Set<string>();
  return panel.open.flatMap(rows).filter((target) => {
    if (reached.has(target.key)) return false;
    reached.add(target.key);
    return true;
  });
}

/**
 * Inbox's rows, top to bottom, which the panel draws, counts and jumps to:
 * the draft cards, then the secrets' rows, then the extensions' rows on
 * Inbox (the posted asks', and the channels' with a message the user has not looked at), then the pinned and active threads' cards, none while no environment is held.
 */
export function inboxRows<File extends FileRef, Thread extends ThreadRef>(
  panel: Pick<
    PanelRows<File, Thread>,
    "drafts" | "secrets" | "extensions" | "threads" | "environmentIds"
  >,
): JumpTarget<File, Thread>[] {
  return [
    ...panel.drafts.map((draft): JumpTarget<File, Thread> => ({
      kind: "draft",
      key: draftKey(draft),
      draft,
    })),
    ...panel.secrets.map((secret): JumpTarget<File, Thread> => ({
      kind: "secret",
      key: secretKey(secret),
      secret,
    })),
    ...extensionRowsOn<File, Thread>(panel.extensions, "inbox"),
    ...panel.extensions
      .filter((row) => row.inbox && row.shelf !== "inbox")
      .map((row): JumpTarget<File, Thread> => ({
        kind: "extension",
        key: extensionRowKey(row),
        row,
      })),
    ...(panel.environmentIds.length === 0
      ? []
      : panel.threads.filter((thread) => thread.shelf === "pinned" || thread.shelf === "active")
    ).map((thread): JumpTarget<File, Thread> => ({ kind: "thread", key: keyOf(thread), thread })),
  ];
}

/** The extensions' rows on `shelf`, in the order they come. */
function extensionRowsOn<File extends FileRef, Thread extends ThreadRef>(
  rows: ReadonlyArray<ExtensionRowRef>,
  shelf: ExtensionRowRef["shelf"],
): JumpTarget<File, Thread>[] {
  return rows
    .filter((row) => row.shelf === shelf)
    .map((row) => ({ kind: "extension", key: extensionRowKey(row), row }));
}
