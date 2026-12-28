// How a Star's repository, its folder on a home, syncs through its origin,
// apart from the workbench so `node --test src/stars/sync.test.ts` can run
// it: which origins the page takes, where it reads the repository's, which
// folder it refuses, what each occasion runs, the commits' messages, and the
// handoff that gives a Star a divergence to reconcile (`syncing.ts` runs it).
import type { MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { withMessageHeader } from "@t3tools/contracts/messageHeader";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";

import { channelOf, conversationOpening } from "./stars.ts";

/** Why the page will not take `url` as an origin, or undefined when it will. */
export function originProblem(url: string): string | undefined {
  const origin = url.trim();
  if (origin === "") return "Give an origin: a Git URL, or a repository's path on the environment.";
  if (/\s/.test(origin)) return "An origin is one URL or path, without spaces.";
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(origin)?.[1]?.toLowerCase();
  // Git takes a path as it is, with no shell to expand `~` and no folder of the user's to resolve it against.
  if (scheme === undefined && !/^[^/\\:]+:/.test(origin) && !origin.startsWith("/"))
    return "Give a repository's path in full, from /, or a Git URL.";
  return undefined;
}

/**
 * The URL of `origin` in a repository's `.git/config`, the one place a
 * Star's origin is kept; undefined where it has none.
 */
export function originOf(config: string): string | undefined {
  let inOrigin = false;
  for (const line of config.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]*)\]/.exec(line)?.[1];
    if (section !== undefined) {
      inOrigin = /^remote\s+"origin"$/.test(section.trim());
      continue;
    }
    const url = inOrigin ? /^\s*url\s*=\s*(.*?)\s*$/.exec(line)?.[1] : undefined;
    if (url !== undefined && url !== "") return url.replace(/^"(.*)"$/, "$1");
  }
  return undefined;
}

/** A Star's folder as the server's status reads it, after its origin was fetched. */
export interface HomeStatus {
  /** The root of the repository holding the folder, without a trailing slash; null where none does. */
  readonly repositoryRoot: string | null;
  readonly branch: string | null;
  /** The commit HEAD is at, null before the first one. */
  readonly head: string | null;
  readonly hasUpstream: boolean;
  readonly ahead: number;
  readonly behind: number;
  /** The uncommitted files, relative to the folder. */
  readonly uncommitted: ReadonlyArray<string>;
}

/**
 * What an occasion runs on the repository, by the ahead and behind counts
 * alone. A full occasion (after a conversation's transcript, on connect, on
 * Sync Star, or a change of a record, `writes`) commits what the repository
 * holds uncommitted, origin or none. With an origin (`remote`): a branch
 * both ahead and behind has diverged, which runs nothing and goes to a
 * Star; otherwise a branch with an upstream the origin has (`published`,
 * which a new origin may not be) pulls, a fast-forward the server's pull
 * is, every time; and a full occasion then pushes, which publishes a branch
 * the origin lacks.
 */
export type SyncPlan =
  | { readonly kind: "diverged" }
  | {
      readonly kind: "run";
      readonly pull: boolean;
      readonly commit: boolean;
      readonly push: boolean;
    };

export function syncPlan(
  status: HomeStatus,
  occasion: "pull" | "full",
  {
    writes = false,
    published = true,
    remote = true,
  }: { readonly writes?: boolean; readonly published?: boolean; readonly remote?: boolean },
): SyncPlan {
  const tracked = remote && status.hasUpstream && published;
  if (tracked && status.ahead > 0 && status.behind > 0) return { kind: "diverged" };
  const full = occasion === "full";
  const commit = full && (writes || status.uncommitted.length > 0);
  return {
    kind: "run",
    pull: tracked,
    commit,
    push: remote && full && status.branch !== null && (!tracked || commit || status.ahead > 0),
  };
}

const withoutTrailingSlash = (path: string) => path.replace(/[/\\]+$/, "");

/** A home as the sync reads it: the Star's folder and the Stars directory holding it, host paths. */
interface SyncedHome {
  readonly root: string;
  readonly directory: string;
}

/**
 * Makes the Star's folder a repository's root before its occasion runs:
 * nothing where it is one, `init` where no repository holds it or another
 * one does (a dev server's Stars directory inside a checkout), and a
 * failure, writing nothing, where the repository holding it is the Stars
 * directory itself, still one repository for every Star, as every
 * directory was until each Star had its own: the split is made by hand
 * (`pult/tasks/star-repo-per-star.task`), never in code. The status after,
 * for the plan.
 */
export async function ownRepository(
  git: {
    readonly status: (root: string) => Promise<HomeStatus>;
    readonly init: (root: string) => Promise<unknown>;
  },
  home: SyncedHome,
): Promise<HomeStatus> {
  const status = await git.status(home.root);
  const holder = status.repositoryRoot;
  if (holder === withoutTrailingSlash(home.root)) return status;
  if (holder === withoutTrailingSlash(home.directory))
    throw new Error(
      `${home.directory} is still one repository for every Star, which Pult no longer commits: each Star's folder must be a repository of its own.`,
    );
  await git.init(home.root);
  return git.status(home.root);
}

/** A Star as the sync reads it: the environments where a channel of its is open on its home there. */
interface SyncedStar {
  readonly id: string;
  readonly awakeOn: ReadonlyArray<string>;
}

/**
 * Whether the sync may commit and pull the Star's repository on the
 * environment now: the environment is `known`, ready with its threads in,
 * where the page holds its Stars' channels' threads, and the Star sleeps
 * there, no channel of its open on that home, since its conversations there
 * write in its folder. Its channels on another environment, or that
 * environment still loading or offline, do not count, nor does any other
 * Star: its repository holds this Star's folder alone.
 */
export function homeSleeps(
  environmentId: string,
  star: SyncedStar,
  known: (environmentId: string) => boolean,
): boolean {
  return known(environmentId) && !star.awakeOn.includes(environmentId);
}

/**
 * The sleeps' occasions since the Stars the sync last saw awake on each
 * environment (`awake`): one for each Star awake on a known environment
 * then and no longer now (`homeSleeps`), committing what its channels left
 * and delivering a handoff that waited, whatever the other Stars do. An
 * environment not known keeps what was seen of it, so a sleep seen while
 * it loads, or while its Stars are missing, is an occasion once it is in;
 * one seen for the first time has none, the connect's sync being its
 * (`syncing.ts`, which forgets an environment no longer ready, so a
 * reconnect is a first sight again).
 */
export function sleepOccasions(
  awake: ReadonlyMap<string, ReadonlyArray<string>>,
  stars: ReadonlyArray<SyncedStar>,
  known: (environmentId: string) => boolean,
): {
  readonly occasions: ReadonlyArray<{ readonly environmentId: string; readonly starId: string }>;
  readonly awake: ReadonlyMap<string, ReadonlyArray<string>>;
} {
  const occasions: Array<{ readonly environmentId: string; readonly starId: string }> = [];
  const next = new Map<string, ReadonlyArray<string>>();
  const environments = new Set([...awake.keys(), ...stars.flatMap((star) => star.awakeOn)]);
  for (const environmentId of environments) {
    const before = awake.get(environmentId);
    if (!known(environmentId)) {
      if (before !== undefined) next.set(environmentId, before);
      continue;
    }
    const now = stars.filter((star) => star.awakeOn.includes(environmentId)).map(({ id }) => id);
    for (const starId of before ?? [])
      if (!now.includes(starId)) occasions.push({ environmentId, starId });
    next.set(environmentId, now);
  }
  return { occasions, awake: next };
}

/**
 * Whether a divergence goes to the Star now, or waits for the sleep's
 * occasion (`sleepOccasions`): now only while the Star sleeps there
 * (`homeSleeps`), nobody writes to its draft, and the occasion is no pull
 * before a wake, since the user is about to write to it.
 */
export const handsOffNow = (input: {
  readonly sleeps: boolean;
  readonly writing: boolean;
  readonly occasion: "pull" | "full";
}) => input.sleeps && !input.writing && input.occasion === "full";

/**
 * Whether a failed pull or push was git refusing it, which goes to the Star:
 * a pull that cannot fast-forward or would overwrite the folder's changes,
 * or a push the origin rejects for history the folder lacks. The server
 * names these reasons; any other failure, a lock or the origin out of reach,
 * is told and tried again.
 */
export function refusedByGit(message: string): boolean {
  return /\((?:pull_not_fast_forward|pull_would_overwrite_changes|push_rejected_non_fast_forward)\)/.test(
    message,
  );
}

const day = (iso: string) =>
  Number.isNaN(Date.parse(iso)) ? iso : new Date(iso).toISOString().slice(0, 10);

/** The commits' messages, deterministic. */
export const commitMessages = {
  conversation: (title: string, endedAt: string) =>
    `Star: ${title.trim() === "" ? "conversation" : title.trim()}, ${day(endedAt)}`,
  sync: (environmentName: string) => `Star: sync from ${environmentName}`,
  settings: () => "Star: settings",
};

/**
 * The first message of the conversation a divergence wakes a Star with,
 * built deterministically: what diverged, the files uncommitted, and the
 * ask to reconcile its folder's repository with git and push, which Pult
 * does not do itself.
 */
export function handoffMessage(input: {
  readonly environmentName: string;
  readonly repository: string;
  readonly branch: string;
  readonly uncommitted: ReadonlyArray<string>;
}): string {
  const upstream = `origin/${input.branch}`;
  return [
    `Pult could not sync your folder's repository, \`${input.repository}\` on ${input.environmentName}, with its origin, and hands it to you to reconcile: \`${input.branch}\` and \`${upstream}\` have diverged, or git refused to bring \`${upstream}\` in over the changes here. \`git fetch origin\`, then \`git status\` and \`git log --stat HEAD...${upstream}\` show what differs.`,
    input.uncommitted.length === 0
      ? ""
      : `Files changed here and not committed:\n${input.uncommitted.map((file) => `- \`${file}\``).join("\n")}`,
    `Reconcile it with git, keeping what both sides know (the transcripts do not conflict, since each environment writes its own folder of them), commit, and push to \`${upstream}\`. Pult does not resolve it itself; it syncs again when you next fall asleep.`,
  ]
    .filter((part) => part !== "")
    .join("\n\n");
}

/**
 * The conversation whose model and modes a handoff wakes the Star with,
 * among its conversations newest first: the woken thread is the Star's
 * default `channel`'s, and takes that channel's newest, the environment's
 * first; with none, any channel's newest, the environment's first, as the
 * plugin's wake falls back (`star-delivery`).
 */
export function handoffModel<
  Thread extends { readonly environmentId: string; readonly tags: ReadonlyArray<string> },
>(
  conversations: ReadonlyArray<Thread>,
  environmentId: string,
  channel: string,
): Thread | undefined {
  const own = conversations.filter((thread) => channelOf(thread) === channel);
  const among = own.length > 0 ? own : conversations;
  return among.find((thread) => thread.environmentId === environmentId) ?? among[0];
}

/** The title of the conversation a handoff wakes, which the server keeps until the Star's first reply retitles it. */
const HANDOFF_TITLE = "Reconcile your repository";

/**
 * The handoff's first turn, which creates its thread in the Star's default
 * `channel`, tagged with it and carrying its header
 * (`conversationOpening`): at the modes of the conversation `handoffModel`
 * picked, and at the Star's model choice for the channel its plugin
 * resolved at them as the handoff wakes, else at that conversation's model,
 * the thread and its first turn alike.
 */
export function handoffTurn(input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly channel: string;
  readonly messageId: MessageId;
  readonly text: string;
  readonly createdAt: string;
  readonly chosen: ModelSelection | null;
  readonly conversation: {
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  };
}) {
  const { runtimeMode, interactionMode } = input.conversation;
  const modelSelection = input.chosen ?? input.conversation.modelSelection;
  return {
    threadId: input.threadId,
    message: {
      messageId: input.messageId,
      role: "user" as const,
      text: input.text,
      attachments: [],
      context: withMessageHeader(undefined, conversationOpening(input.channel)),
    },
    runtimeMode,
    interactionMode,
    modelSelection,
    bootstrap: {
      createThread: {
        projectId: input.projectId,
        title: HANDOFF_TITLE,
        modelSelection,
        runtimeMode,
        interactionMode,
        branch: null,
        worktreePath: null,
        createdAt: input.createdAt,
        tags: [`pult:channel:${input.channel}`],
      },
    },
  };
}

/**
 * The handoff's thread id, deterministic from the repository, the commit its
 * branch is at and how far behind the origin it is, so a divergence is
 * handed to the Star once, whichever page sees it and however often, and
 * again only when either side moves: Pult commits nothing on a diverged
 * home, and the origin's new commits raise the count.
 */
export async function handoffThreadId(input: {
  readonly environmentId: string;
  /** The repository's root, the Star's folder. */
  readonly root: string;
  readonly branch: string;
  readonly head: string | null;
  readonly behind: number;
}): Promise<string> {
  const key = [
    "pult-star-handoff",
    input.environmentId,
    input.root,
    input.branch,
    input.head ?? "",
    String(input.behind),
  ].join("\n");
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)),
  );
  const hex = Array.from(digest.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  // A UUID's shape, version 5's bits, as the server's ids are UUIDs.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}
