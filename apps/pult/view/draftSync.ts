// What the syncer between a server's draft and its composer in the page does
// (`drafts.ts`; `pult/decisions`, `thread-drafts`), apart from the store so
// `node --test view/draftSync.test.ts` can run it. Each side is compared
// with itself as last seen, never with the other, since the composer holds a
// field in its own form (a workspace as its mode, branch and folder): a field
// the user changed since the last save is saved, the last save winning; one
// the page left alone takes the server's change.
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";

/** A draft not yet started, as the plugin's `GET drafts` serves it (`src/stars/plugin.ts`): everything `pult_thread_draft_create` takes, as it stands now. */
export interface ServerDraft {
  readonly id: string;
  readonly title: string;
  readonly projectId: string;
  readonly message: string;
  /** The workspace its thread is launched in; null for the project's default. */
  readonly workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | null;
  readonly tags: ReadonlyArray<string>;
  /** Its model; null for the one the composer picks. */
  readonly modelSelection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly snoozedUntil: string | null;
  readonly created: string;
}

/** The fields of a draft the composer edits and the syncer keeps in step. */
export type SyncedFields = Pick<
  ServerDraft,
  "message" | "workspaceStrategy" | "modelSelection" | "runtimeMode" | "interactionMode"
>;

const SYNCED_KEYS = [
  "message",
  "workspaceStrategy",
  "modelSelection",
  "runtimeMode",
  "interactionMode",
] as const satisfies ReadonlyArray<keyof SyncedFields>;

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** Each side as the syncer last saw it, after its last take or save. */
export interface Seen {
  readonly server: SyncedFields;
  readonly local: SyncedFields;
}

/** What to do now: the fields to put into the composer, and those to save to the server. */
export interface Reconciled {
  readonly take: Partial<SyncedFields>;
  readonly save: Partial<SyncedFields>;
}

/**
 * The user's changes since `seen` are saved, whatever the server did
 * meanwhile; the server's changes since `seen` to a field the user left
 * alone are taken.
 */
export function reconcile(server: SyncedFields, local: SyncedFields, seen: Seen): Reconciled {
  const take: Partial<Record<keyof SyncedFields, unknown>> = {};
  const save: Partial<Record<keyof SyncedFields, unknown>> = {};
  for (const key of SYNCED_KEYS) {
    if (!same(local[key], seen.local[key])) save[key] = local[key];
    else if (!same(server[key], seen.server[key])) take[key] = server[key];
  }
  return { take: take as Partial<SyncedFields>, save: save as Partial<SyncedFields> };
}

/** What the syncer has seen after taking `taken` into the composer, which then holds `local`: those fields alone, so an edit not yet saved stays the user's. */
export function afterTake(seen: Seen, taken: Partial<SyncedFields>, local: SyncedFields): Seen {
  const server: Record<string, unknown> = { ...seen.server };
  const composer: Record<string, unknown> = { ...seen.local };
  for (const key of Object.keys(taken) as Array<keyof SyncedFields>) {
    server[key] = taken[key];
    composer[key] = local[key];
  }
  return { server: server as SyncedFields, local: composer as SyncedFields };
}

/** What the syncer has seen after saving `sent`'s fields, which the server answered with `saved`: those fields alone, so a change the server took meanwhile is still the server's to give. */
export function afterSave(
  seen: Seen,
  saved: SyncedFields,
  sent: Partial<SyncedFields>,
  local: SyncedFields,
): Seen {
  const server: Record<string, unknown> = { ...seen.server };
  const composer: Record<string, unknown> = { ...seen.local };
  for (const key of Object.keys(sent) as Array<keyof SyncedFields>) {
    server[key] = saved[key];
    composer[key] = local[key];
  }
  return { server: server as SyncedFields, local: composer as SyncedFields };
}

/** The composer store's maps a server's draft lives in, by its draft id: its composer, its session and, once sent, its thread. */
export interface DraftMaps {
  readonly draftsByThreadKey: Readonly<Record<string, unknown>>;
  readonly draftThreadsByThreadKey: Readonly<Record<string, unknown>>;
  readonly promotedDraftRedirects: Readonly<Record<string, unknown>>;
}

/**
 * Whether a change of the composer store from `previous` to `next` touched
 * one of `draftIds`' entries, which the store replaces on each of its
 * changes and keeps on any other's: a keystroke in a thread's composer
 * touches none, and the syncer leaves it unanswered.
 */
export function touchesAny(
  next: DraftMaps,
  previous: DraftMaps,
  draftIds: Iterable<string>,
): boolean {
  const maps = [
    "draftsByThreadKey",
    "draftThreadsByThreadKey",
    "promotedDraftRedirects",
  ] as const satisfies ReadonlyArray<keyof DraftMaps>;
  const changed = maps.filter((map) => next[map] !== previous[map]);
  if (changed.length === 0) return false;
  for (const id of draftIds)
    if (changed.some((map) => next[map][id] !== previous[map][id])) return true;
  return false;
}

/**
 * New Thread's draft in a project: the newest of `drafts` (listed newest
 * first) that holds no text on the server, is not snoozed at `now` and that
 * `held` does not say the page holds something of, or is sending; null for
 * none, when New Thread makes one.
 */
export function newestEmpty(
  drafts: ReadonlyArray<ServerDraft>,
  projectId: string,
  now: number,
  held: (draft: ServerDraft) => boolean,
): string | null {
  const draft = drafts.find(
    (candidate) =>
      candidate.projectId === projectId &&
      candidate.message === "" &&
      (candidate.snoozedUntil === null || Date.parse(candidate.snoozedUntil) <= now) &&
      !held(candidate),
  );
  return draft?.id ?? null;
}

/** The draft's fields the syncer keeps. */
export const syncedOf = (draft: ServerDraft): SyncedFields => ({
  message: draft.message,
  workspaceStrategy: draft.workspaceStrategy,
  modelSelection: draft.modelSelection,
  runtimeMode: draft.runtimeMode,
  interactionMode: draft.interactionMode,
});

/** A draft session's workspace, as the composer store keeps it. */
export interface ComposerWorkspace {
  readonly envMode: "local" | "worktree";
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly startFromOrigin: boolean;
  readonly worktreeRepositories?: ReadonlyArray<string>;
}

/** The workspace a launch takes for the composer's: a new worktree from its base, a worktree bound, else the project's root. */
export function strategyOf(workspace: ComposerWorkspace): ServerDraft["workspaceStrategy"] {
  if (workspace.envMode === "worktree")
    return workspace.branch === null
      ? null
      : {
          type: "worktree",
          baseRef: workspace.branch,
          ...(workspace.startFromOrigin ? { startFromOrigin: true } : {}),
          ...(workspace.worktreeRepositories === undefined
            ? {}
            : { repositories: workspace.worktreeRepositories.map((path) => ({ path })) }),
        };
  return workspace.worktreePath === null
    ? { type: "root" }
    : { type: "existing_worktree", worktreePath: workspace.worktreePath };
}

/** The composer's workspace for a launch's; undefined for the project's default, which leaves the composer's as it is. */
export function workspaceOf(
  strategy: ServerDraft["workspaceStrategy"],
): (ComposerWorkspace & { readonly workspaceExplicit: true }) | undefined {
  if (strategy === null) return undefined;
  switch (strategy.type) {
    case "root":
      return {
        envMode: "local",
        branch: strategy.branch ?? null,
        worktreePath: null,
        startFromOrigin: false,
        workspaceExplicit: true,
      };
    case "existing_worktree":
      return {
        envMode: "local",
        branch: strategy.branch ?? null,
        worktreePath: strategy.worktreePath,
        startFromOrigin: false,
        workspaceExplicit: true,
      };
    case "worktree":
      return {
        envMode: "worktree",
        branch: strategy.baseRef,
        worktreePath: null,
        startFromOrigin: strategy.startFromOrigin ?? false,
        ...(strategy.repositories === undefined
          ? {}
          : { worktreeRepositories: strategy.repositories.map(({ path }) => path) }),
        workspaceExplicit: true,
      };
  }
}
