// How the panel presents threads, after upstream's shelved sidebar
// (`Sidebar.tsx` and `Sidebar.logic.ts` in the fork's web app): its shelves
// and their order, its row status, and the store's flattened threads. Ported
// from pult-extension's `src/threads/presentation.ts` and `src/shellBridge.ts`.
import {
  type EnvironmentThreadShell,
  presentThreadShell,
  resolveThreadWorkingStartedAt,
} from "@t3tools/client-runtime/state/models";
import {
  isThreadWorking,
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "@t3tools/client-runtime/state/thread-inbox";
import {
  canSnooze,
  effectiveSnoozed,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  resolveSettledThreadTimestamp,
  sortPinnedThreadsByOrderKey,
  sortSettledThreads,
} from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { instantText } from "../stars/schedules.ts";
import {
  scopedKey,
  type ShellProject,
  type ShellThread,
  type ShelfName,
  type ThreadFeatures,
} from "./store.ts";

/**
 * Before the server has said, none of the thread features (`pult/decisions`,
 * `capability-gated-rpcs`). Without settlement or snooze, as on a stock
 * server, no thread sits on those shelves and their actions are hidden, as
 * upstream's sidebar does.
 */
export const NO_THREAD_FEATURES: ThreadFeatures = {
  settlement: false,
  snooze: false,
  pinning: false,
};

export interface Shelves {
  readonly pinned: ReadonlyArray<EnvironmentThreadShell>;
  readonly active: ReadonlyArray<EnvironmentThreadShell>;
  readonly working: ReadonlyArray<EnvironmentThreadShell>;
  readonly snoozed: ReadonlyArray<EnvironmentThreadShell>;
  readonly settled: ReadonlyArray<EnvironmentThreadShell>;
}

const SHELF_ORDER: ReadonlyArray<ShelfName> = ["pinned", "active", "working", "snoozed", "settled"];

/**
 * Which of the threads an active shelf would hold work, and when one came
 * back from working: an observation of upstream's inbox return tracker
 * (`createInboxReturnTracker`), which holds a thread on the working shelf a
 * moment after its run ends, as an orchestrator's next run may follow at once.
 * Without one, a thread works while it reads as working.
 */
export interface WorkingObservation {
  readonly isWorking: (thread: EnvironmentThreadShell) => boolean;
  readonly returnedAt: (thread: EnvironmentThreadShell) => number | undefined;
}

const UNOBSERVED: WorkingObservation = { isWorking: isThreadWorking, returnedAt: () => undefined };

/** Not archived or deleted: a thread the panel shows, on a shelf or under its root's card. */
function isPresent(thread: EnvironmentThreadShell): boolean {
  return thread.archivedAt === null && thread.deletedAt === null;
}

/** Threads the sidebar lists on its shelves: present, and neither a subagent nor a side chat, which live in their parent. */
function isListed(thread: EnvironmentThreadShell): boolean {
  return (
    isPresent(thread) &&
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.lineage.sideChat !== true
  );
}

/** The prefix of the tag a Star gives every thread it launches, `pult:child:star:<id>` (its stock instructions, `plugins/pult/src/stars/agents.ts`). */
const STAR_LAUNCHED_TAG = "pult:child:star:";

/** Whether a Star launched `thread`, by its `pult:child:star:<id>` tag: a thread kept off the active shelf. */
function isStarLaunched(thread: Pick<EnvironmentThreadShell, "source">): boolean {
  return thread.source.tags?.some((tag) => tag.startsWith(STAR_LAUNCHED_TAG)) === true;
}

/**
 * Upstream's shelf for a thread: snooze wins until its wake time, then
 * settlement wins over a stale pin. Null for a thread the sidebar does not list.
 */
export function shelfOf(
  thread: EnvironmentThreadShell,
  now: string,
  features: ThreadFeatures,
): ShelfName | null {
  if (!isListed(thread)) return null;
  if (features.snooze && effectiveSnoozed(thread, { now })) return "snoozed";
  if (features.settlement && thread.settledOverride === "settled") return "settled";
  return thread.pinnedAt === null ? "active" : "pinned";
}

/**
 * The threads on upstream's shelves (`shelfOf`), each under its own
 * environment's features, every shelf merging the environments as
 * upstream's sidebar does with its working shelf on: an active thread that
 * works sits on the working shelf instead (`observation`), and one a Star
 * launched is off the active and working shelves, a pin keeping it
 * (`isStarLaunched`).
 * Pinned follow their arranged order, active the latest return (made,
 * unsettled, sent to or finished), working the latest message sent, snoozed
 * the soonest wake, settled the newest settlement.
 */
export function shelve(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  now: string,
  featuresOf: (environmentId: string) => ThreadFeatures,
  observation: WorkingObservation = UNOBSERVED,
): Shelves {
  const shelves: Record<ShelfName, Array<EnvironmentThreadShell>> = {
    pinned: [],
    active: [],
    working: [],
    snoozed: [],
    settled: [],
  };
  for (const thread of threads) {
    const shelf = shelfOf(thread, now, featuresOf(thread.environmentId));
    if (shelf === null || (shelf === "active" && isStarLaunched(thread))) continue;
    if (shelf === "active" && observation.isWorking(thread)) shelves.working.push(thread);
    else shelves[shelf].push(thread);
  }
  const { pinned, active, working, snoozed, settled } = shelves;
  const wakeMs = (thread: EnvironmentThreadShell) => Date.parse(thread.snoozedUntil ?? "") || 0;
  return {
    pinned: sortPinnedThreadsByOrderKey(pinned),
    active: sortInboxThreadsByReturn(active, observation.returnedAt),
    working: sortWorkingThreadsBySend(working),
    snoozed: snoozed.toSorted((left, right) => wakeMs(left) - wakeMs(right)),
    settled: sortSettledThreads(settled),
  };
}

/** How long before its prompt cache expires a card warns of it. */
const PROMPT_CACHE_WARNING_MS = 10 * 60_000;

/** A card's warning that its thread's prompt cache is about to expire, from 10 minutes before until it does; null otherwise. */
export function promptCacheWarning(
  thread: Pick<ShellThread, "promptCacheExpiresAt">,
  now: number,
): string | null {
  const left = Date.parse(thread.promptCacheExpiresAt ?? "") - now;
  if (!(left > 0 && left <= PROMPT_CACHE_WARNING_MS)) return null;
  return `Prompt cache expires in ${Math.ceil(left / 60_000)}m`;
}

/** A card's status for a thread a usage limit stopped: `Limited · resets 14:00`, the day named outside today (`instantText`), `Limited` with no reset time. */
export function limitedLabel(
  usageLimit: NonNullable<ShellThread["usageLimit"]>,
  now: number,
  zone: string,
): string {
  if (usageLimit.resetsAt === null) return "Limited";
  return `Limited · resets ${instantText(usageLimit.resetsAt, now, zone).replace(/^today /, "")}`;
}

/** The card only the user can answer that the shell says awaits them, a secret's or a link's: its turn item's id (upstream's `secretRequestAsPendingInput`) and when it asked. */
function pendingCardOf(thread: EnvironmentThreadShell): ShellThread["pendingCard"] {
  const request = thread.source.pendingRuntimeRequest;
  if (request?.kind !== "user_input" || request.userOnly !== true) return null;
  return { id: request.id, since: DateTime.formatIso(request.createdAt) };
}

/** The next time one of `threads` wakes from its snooze, after `now`. */
export function nextWake(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  now: number,
): number | null {
  const wakes = threads
    .map((thread) => Date.parse(thread.snoozedUntil ?? ""))
    .filter((ms) => ms > now);
  return wakes.length === 0 ? null : Math.min(...wakes);
}

/**
 * R in motion, W waiting on the user, F failed. The sidebar's grey Waiting,
 * an agent stopped with background work that will wake it, is not the user's
 * turn, and counts as in motion: R.
 */
export type StatusBadge = "R" | "W" | "F";

export interface ThreadStatus {
  /** Upstream's label for the status, as its sidebar shows it. */
  readonly label: string;
  readonly badge: StatusBadge | null;
}

/**
 * The shelved sidebar's row status (the fork's `resolveSidebarThreadStatus`,
 * then the row's Woke and Done), with the older pill's Plan Ready between the
 * failures and Woke.
 */
export function threadStatus(thread: EnvironmentThreadShell, now: string): ThreadStatus | null {
  if (thread.hasPendingApprovals) return { label: "Approval", badge: "W" };
  if (thread.hasPendingUserInput) return { label: "Input", badge: "W" };
  switch (thread.runtime?.status) {
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      // A native /goal keeps the agent going across turns until it is met.
      return { label: thread.goal?.status === "active" ? "Goal" : "Working", badge: "R" };
    case "idle":
      return { label: "Waiting", badge: "R" };
    case "failed":
      return thread.runtime.lastErrorClass === "usage_limit"
        ? { label: "Limited", badge: "F" }
        : { label: "Failed", badge: "F" };
  }
  if (
    thread.interactionMode === "plan" &&
    thread.hasActionableProposedPlan &&
    isLatestRunSettled(thread)
  ) {
    return { label: "Plan Ready", badge: "W" };
  }
  if (isWoke(thread, now)) return { label: "Woke", badge: "W" };
  if (hasUnseenCompletion(thread)) return { label: "Done", badge: null };
  return null;
}

/** Upstream's `isLatestRunSettled` (`session-logic.ts` in the fork's web app). */
function isLatestRunSettled({ latestRun, runtime }: EnvironmentThreadShell): boolean {
  if (latestRun === null) return false;
  switch (latestRun.status) {
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      return false;
  }
  return runtime?.activeRunId !== latestRun.runId;
}

/**
 * A snoozed thread that woke and has not been visited since; settling it
 * clears it. An unparseable visit counts as none, so it cannot eat the wake.
 */
function isWoke(thread: EnvironmentThreadShell, now: string): boolean {
  const wokeAt = Date.parse(threadWokeAt(thread, { now }) ?? "");
  if (Number.isNaN(wokeAt) || thread.settledOverride === "settled") return false;
  const visitedAt = Date.parse(thread.lastVisitedAt ?? "");
  return Number.isNaN(visitedAt) || visitedAt < wokeAt;
}

/** A run that completed since the last visit; a thread never visited counts as read. */
function hasUnseenCompletion(thread: EnvironmentThreadShell): boolean {
  const completedAt = Date.parse(thread.latestRun?.completedAt ?? "");
  if (Number.isNaN(completedAt) || !thread.lastVisitedAt) return false;
  const visitedAt = Date.parse(thread.lastVisitedAt);
  return Number.isNaN(visitedAt) || completedAt > visitedAt;
}

/** A project as the store has it. */
export function shellProject(
  environmentId: string,
  project: OrchestrationProjectShell,
): ShellProject {
  return {
    environmentId,
    id: project.id,
    name: project.title,
    root: project.workspaceRoot,
    icon: project.projectIcon ?? null,
    faviconPath: project.faviconPath ?? null,
  };
}

/** An environment's shell as the model holds it: its presented threads, its projects and its server's features. */
export interface EnvironmentShell {
  readonly environmentId: string;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly features: ThreadFeatures;
  /** The projects it draws as no project, its Pult plugin's (`src/stars/hidden.ts`). */
  readonly hidden: ReadonlySet<string>;
}

/** Whether `thread` is of a hidden project, a Star's: its conversation, on no shelf (`src/stars/`). */
export function isStarThread(
  thread: Pick<EnvironmentThreadShell, "projectId">,
  hidden: ReadonlySet<string>,
): boolean {
  return hidden.has(thread.projectId);
}

/**
 * The store's threads, every environment's: shelf by shelf, as upstream's
 * sidebar lists them (`shelve`), each in its shelf's order across the
 * environments; then the subagents, which upstream lists in their parent and
 * the panel under their root's card, the Stars' threads, each its Star's
 * conversation, and the threads a Star launched while off the Inbox
 * (`shelve`), all on no shelf. Archived and deleted ones go nowhere.
 */
/**
 * An environment's shell rows presented (`presentThreadShell`), each row object once: the shell
 * keeps an unchanged row's object across batches, so a row it kept keeps its presented thread.
 */
export function threadPresenter(
  environmentId: EnvironmentId,
): (row: OrchestrationV2ThreadShell) => EnvironmentThreadShell {
  const presented = new WeakMap<OrchestrationV2ThreadShell, EnvironmentThreadShell>();
  return (row) => {
    let thread = presented.get(row);
    if (thread === undefined) {
      thread = presentThreadShell(environmentId, row);
      presented.set(row, thread);
    }
    return thread;
  };
}

/**
 * `next` holds `previous`'s rows, every field but the cursor the same: a shell batch whose deltas
 * changed no row moves the cursor alone (`applyShellStreamEvents`), and presents as before.
 */
export function onlyCursorMoved(
  previous: OrchestrationV2ShellSnapshot,
  next: OrchestrationV2ShellSnapshot,
): boolean {
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  return [...keys].every(
    (key) =>
      key === "snapshotSequence" ||
      previous[key as keyof OrchestrationV2ShellSnapshot] ===
        next[key as keyof OrchestrationV2ShellSnapshot],
  );
}

export function shellThreads(
  environments: ReadonlyArray<EnvironmentShell>,
  now: string,
  observation: WorkingObservation = UNOBSERVED,
): Array<ShellThread> {
  const threads = environments.flatMap((environment) => environment.threads);
  const features = new Map(
    environments.map((environment) => [environment.environmentId, environment.features]),
  );
  const featuresOf = (environmentId: string) => features.get(environmentId) ?? NO_THREAD_FEATURES;
  const byId = new Map(
    environments.flatMap((environment) =>
      environment.projects.map(
        (project) => [scopedKey(environment.environmentId, project.id), project] as const,
      ),
    ),
  );
  const hidden = new Map(
    environments.map((environment) => [environment.environmentId, environment.hidden]),
  );
  const inStar = (thread: EnvironmentThreadShell) =>
    hidden.get(thread.environmentId)?.has(thread.projectId) === true;
  const shelves = shelve(
    threads.filter((thread) => !inStar(thread)),
    now,
    featuresOf,
    observation,
  );
  const subagents = threads.filter(
    (thread) => isPresent(thread) && thread.lineage.relationshipToParent === "subagent",
  );
  const sideChats = threads.filter(
    (thread) => isPresent(thread) && thread.lineage.sideChat === true,
  );
  const stars = threads.filter((thread) => isListed(thread) && inStar(thread));
  const shelved = new Set(SHELF_ORDER.flatMap((shelf) => shelves[shelf]));
  const offInbox = threads.filter(
    (thread) => isListed(thread) && !inStar(thread) && !shelved.has(thread),
  );
  const present = (
    thread: EnvironmentThreadShell,
    shelf: ShelfName | null,
    offInbox = false,
  ): ShellThread => {
    const project = byId.get(scopedKey(thread.environmentId, thread.projectId));
    const settled =
      featuresOf(thread.environmentId).settlement && thread.settledOverride === "settled";
    return {
      environmentId: thread.environmentId,
      id: thread.id,
      shelf,
      offInbox,
      settled,
      settledAt: settled ? thread.settledAt : null,
      parentId: thread.lineage.parentThreadId,
      sideChat: thread.lineage.sideChat === true,
      rootId: thread.lineage.rootThreadId,
      projectId: thread.projectId,
      projectName: project?.title ?? thread.projectId,
      projectRoot: project?.workspaceRoot ?? null,
      checkoutRoot: thread.worktreePath ?? project?.workspaceRoot ?? null,
      projectIcon: project?.projectIcon ?? null,
      projectFaviconPath: project?.faviconPath ?? null,
      // A Star's conversation is named as the Star, its project's title, which the Stars' model keeps as the Star's name; the server's own title stays in its transcript.
      title:
        project !== undefined && thread.lineage.parentThreadId === null && inStar(thread)
          ? project.title
          : thread.title,
      providerInstanceId: thread.modelSelection.instanceId,
      tags: thread.source.tags ?? [],
      branch: thread.branch,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      hasUserMessage: thread.latestUserMessageAt !== null,
      ageFrom:
        shelf === "settled" || (shelf === null && settled)
          ? resolveSettledThreadTimestamp(thread)
          : (thread.latestRun?.completedAt ?? thread.latestUserMessageAt ?? thread.updatedAt),
      promptCacheExpiresAt:
        thread.source.promptCacheExpiresAt == null
          ? thread.source.promptCacheExpiresAt
          : DateTime.formatIso(thread.source.promptCacheExpiresAt),
      woke: isWoke(thread, now),
      working: threadStatus(thread, now)?.badge === "R",
      waiting: thread.runtime?.status === "idle",
      workingSince: resolveThreadWorkingStartedAt(thread),
      pinned: thread.pinnedAt !== null,
      awaitsUser: thread.hasPendingApprovals || thread.hasPendingUserInput,
      pendingCard: pendingCardOf(thread),
      canSnooze: canSnooze(thread, { now }),
      usageLimit:
        thread.runtime?.status === "failed" && thread.runtime.lastErrorClass === "usage_limit"
          ? { resetsAt: thread.runtime.usageLimitResetAt ?? null }
          : null,
      latestRun:
        thread.latestRun === null
          ? null
          : {
              status: thread.latestRun.status,
              startedAt: thread.latestRun.startedAt,
              finishedAt: thread.latestRun.completedAt,
            },
      goal: thread.goal?.objective ?? null,
    };
  };
  return [
    ...SHELF_ORDER.flatMap((shelf) => shelves[shelf].map((thread) => present(thread, shelf))),
    ...subagents.map((thread) => present(thread, null)),
    ...sideChats.map((thread) => present(thread, null)),
    ...stars.map((thread) => present(thread, null)),
    ...offInbox.map((thread) => present(thread, null, true)),
  ];
}
