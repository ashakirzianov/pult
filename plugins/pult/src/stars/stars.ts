// The Stars of this server (monore `pult/tasks/durable-agent-sleep.task/design.md`, `pult/tasks/star-channels.task`):
// found on demand from the store and the record files, kept up in their folders, their conversations,
// one current per channel, which a `pult:channel:<slug>` tag names (an untagged thread is none), put to
// sleep and transcribed once a minute and before one is handed to anyone. The plugin persists nothing.
import { CommandId, ProjectId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  linkOriginIsFenced,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_RUNTIME_MODE } from "@t3tools/contracts/providerPolicy";

import {
  Context,
  DateTime,
  Digest,
  Effect,
  FileSystem,
  HostProcess,
  Path,
  ProjectService,
  ProviderRegistry,
  Scheduler,
  Schema,
  Semaphore,
  ServerConfig,
  SecureRandom,
  ServerEnvironment,
  ThreadLaunchGuard,
  ThreadManagementService,
} from "../host.ts";
import * as Toolchain from "../watchers/toolchain.ts";
import { AGENTS_TEXT, agentsOutdated } from "./agents.ts";
import { asksFolderOf } from "./forAsks.ts";
import { channelsFolderOf } from "../channels/channels.ts";
import { type Channel, isChannel, taggedChannel } from "./channels.ts";
import {
  AGENTS_FILE,
  DEFAULT_STAR_NAME,
  HEAD_FILE,
  starFolder,
  INSTRUCTIONS_FILE,
  isInStarFolder,
  parseHead,
  parseRecord,
  RECORD_FILE,
  type RecordFields,
  STAR_BUNDLE_SUFFIX,
  STAR_PROJECT_ICON,
  type StarForm,
  type StarRecord,
  STARS_DIRECTORY,
  starName,
  withHeadFields,
  withRecordFields,
} from "./record.ts";
import {
  type ChannelSettingsChanges,
  channelSettings as readChannelSettings,
  rotateOnContext,
  wakeChannelModel,
  writeChannelSettings,
} from "./settings.ts";
import {
  asleepBy,
  type RotateOnContext,
  type SleepInput,
  type Wakefulness,
  wakefulness,
} from "./sleep.ts";
import {
  formatTranscript,
  isTranscriptName,
  mayNameThread,
  parseTranscript,
  transcriptHead,
  transcriptName,
  type Transcript,
  transcriptsFolder,
} from "./transcript.ts";

/** How often the pass looks at every Star; the scheduler ticks more often. */
const PASS_INTERVAL_MS = 60_000;
/** How many of a Star's latest settled conversations each look sees to the transcripts of. */
const TRANSCRIPTS_KEPT = 10;
/** Later than any settlement: the first page of settled threads starts below it. */
const NEWEST_SETTLED = "9999-12-31T23:59:59.999Z";
/** How many settled threads one page of the search for a channel's latest reads at least. */
const SETTLED_PAGE = 25;
/** How many of the project's latest settled threads the search for a wake's model reads at most. */
const WAKE_SEARCH = 100;

/**
 * The Star's project whose lock the fiber holds inside `withConversation`, so a launch made there
 * (`deliver`'s wake), decided under that lock already, passes the launch guard without a lookup.
 */
const HeldStarLock = Context.Reference<ProjectId | undefined>("pult/stars/HeldStarLock", {
  defaultValue: () => undefined,
});

/** A conversation's channel, by its first valid channel tag, which `isConversation` holds it to. */
const channelOf = (thread: Pick<OrchestrationV2ThreadShell, "id" | "tags">): Channel => {
  const channel = taggedChannel(thread.tags);
  if (channel === undefined)
    throw new Error(
      `unreachable: the thread ${thread.id} has no channel tag, so it is no conversation`,
    );
  return channel;
};

export interface Star {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly tint: string;
  readonly created: string;
  /** The channel the page opens and where a message naming none lands, as the record read last names it. */
  readonly defaultChannel: Channel;
  /** The record's `default-channel` that is no slug, told to the Star (`deliver.ts`); absent where none is. */
  readonly misnamedDefaultChannel?: string | undefined;
  readonly root: string;
  readonly projectId: ProjectId;
  /** Its form: a folder of the Stars directory, or a bundle of `.pult` itself (`record.ts`). */
  readonly form: StarForm;
}

/**
 * What `withConversation` hands its use, for the channel it names: that channel's open conversation
 * created last, and the one a wake takes its model and modes from: the newest of that channel, open
 * or ended, else of any channel.
 */
export interface Conversations {
  readonly current: OrchestrationV2ThreadShell | null;
  readonly newest: OrchestrationV2ThreadShell | null;
}

/** An open channel as the view serves it: its slug, its current conversation's thread, and its deadline or what holds it. */
export interface ChannelView {
  readonly slug: Channel;
  readonly threadId: ThreadId;
  readonly sleeps: { readonly at: string } | { readonly heldBy: string };
}

/** What a page draws, as `GET /stars` serves it. */
export interface StarsView {
  readonly directory: string;
  readonly hidden: ReadonlyArray<ProjectId>;
  readonly stars: ReadonlyArray<
    Star & {
      readonly instructions: string;
      /** Every open channel, the default among them, by slug; `asleepSince`, `model` and `conversations` are `defaultChannel`'s. */
      readonly channels: ReadonlyArray<ChannelView>;
      readonly asleepSince: string;
      /** The model a wake into the default channel takes: the Star's choice for it at the `newest` of `withConversation`'s runtime mode (the default runtime mode before the Star's first conversation), else that conversation's; null where neither is. */
      readonly model: ModelSelection | null;
      /** The default channel's transcripts' names; another channel's are `channelTranscripts`'. */
      readonly conversations: ReadonlyArray<string>;
    }
  >;
}

/** A channel's settings as its shelf shows them, `GET stars/<id>/channels/<slug>/settings`, at the runtime mode of its newest conversation (`withConversation`'s, the default before the Star's first). */
export interface ChannelSettingsView {
  /** What a fresh conversation takes: the files' choice, else the newest conversation's, as a wake takes it; null where neither is. */
  readonly model: ModelSelection | null;
  /** The file of the `model` key, or the newest conversation; null with no model. */
  readonly modelFrom: "channel" | "shared" | "conversation" | null;
  readonly rotateOnContext: RotateOnContext;
  readonly rotateFrom: "channel" | "shared" | "default";
  /** Its newest conversation's settle while none is open; null while one is open, and before its first. */
  readonly asleepSince: string | null;
  /** What is wrong with the files, in the plugin's sentences; nothing is told to the channel. */
  readonly problems: ReadonlyArray<string>;
}

export class StarsError extends Schema.TaggedError<StarsError>()("StarsError", {
  operation: Schema.Literals([
    "find",
    "create",
    "write-record",
    "write-settings",
    "look",
    "read",
    "converse",
  ]),
  starId: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    if (this.operation === "converse") return NO_CHANNELS(this.starId ?? "");
    return `Pult could not ${this.operation} the Stars${this.starId === undefined ? "" : ` (${this.starId})`}.`;
  }
}

/** Why a Star of the new form takes no conversation: channels leave the Star (design §10), and it is written to in its channel `main`. */
const NO_CHANNELS = (starId: string) =>
  `The Star ${starId} is of the new form, a bundle, which holds no conversation per channel: write to it in its channel main.`;

/** A Star's own request to sleep at the end of `runId`, made at `calledAt`. */
export interface StarSleepRequest {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly calledAt: DateTime.Utc;
}

/** A request to sleep: the Star's own, or the user's, Refresh Context, the thread alone, now. */
export type SleepRequest = StarSleepRequest | { readonly threadId: ThreadId };

/** What holds a conversation awake, as the view's `sleeps` names it. */
export type HeldBy = Extract<Wakefulness, { kind: "held" }>["by"];

/** What a look did with a conversation: settled it, or left it awake, with what holds it where something does. */
type SleepOutcome = { readonly slept: true } | { readonly slept: false; readonly heldBy?: HeldBy };

/** What the user's request answers: settled, or refused naming its hold, or the Star asleep already. */
export type SleepByHand =
  | { readonly slept: true }
  | { readonly slept: false; readonly heldBy: HeldBy }
  | { readonly slept: false; readonly asleep: true };

export interface Stars {
  /** The old form's Stars directory, `.pult/stars`, which the page watches and the schedules read. */
  readonly directory: string;
  /** The new form's, `.pult` itself, where a Star is a bundle `<name>.star` beside `monore/` and `asks/`. */
  readonly bundleDirectory: string;
  readonly list: Effect.Effect<ReadonlyArray<Star>, StarsError>;
  readonly get: (id: string) => Effect.Effect<Star | undefined, StarsError>;
  /** The Star whose conversation the thread is, a root thread of its project no fenced link started, and its channel. */
  readonly ofThread: (
    threadId: ThreadId,
  ) => Effect.Effect<{ readonly star: Star; readonly channel: Channel } | undefined, StarsError>;
  /** Under the Star's lock, once the Star is looked at: the conversations of `channel`. */
  readonly withConversation: <A, E, R>(
    star: Star,
    channel: Channel,
    use: (conversations: Conversations) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | StarsError, R>;
  /** The look under the Star's lock with that conversation's deadline taken as passed: every hold applies, and the settle expects the request's run as the latest. */
  readonly sleepNow: (star: Star, request: StarSleepRequest) => Effect.Effect<void>;
  /** The user's request, Refresh Context: the look under the Star's lock with the channel's current conversation's deadline taken as passed, every hold applying; the default channel where it names none. */
  readonly sleepByHand: (star: Star, channel?: Channel) => Effect.Effect<SleepByHand, StarsError>;
  readonly view: Effect.Effect<StarsView, StarsError>;
  /** The names of the channel's transcripts on this server, oldest first, which a channel's fold draws. */
  readonly channelTranscripts: (
    star: Star,
    channel: Channel,
  ) => Effect.Effect<ReadonlyArray<string>, StarsError>;
  /** The channel's settings as its shelf shows them. */
  readonly channelSettings: (
    star: Star,
    channel: Channel,
  ) => Effect.Effect<ChannelSettingsView, StarsError>;
  /** Writes `changes` into the channel's own settings file, then answers as `channelSettings` does. */
  readonly setChannelSettings: (
    star: Star,
    channel: Channel,
    changes: ChannelSettingsChanges,
  ) => Effect.Effect<ChannelSettingsView, StarsError>;
  readonly transcript: (
    star: Star,
    name: string,
    channel?: Channel,
  ) => Effect.Effect<ReturnType<typeof parseTranscript>, StarsError>;
  /** The transcript of the default channel's whose front matter names the thread, with its name; a defect where two do. */
  readonly transcriptOfThread: (
    star: Star,
    threadId: string,
  ) => Effect.Effect<(Transcript & { readonly name: string }) | undefined, StarsError>;
  /**
   * A bundle in a fresh folder of `.pult` named after `name` (`starFolder`), fixed from then on: the
   * template Star copied as it stands, its default channel made where there is none, and its head
   * stamped with an id, the time and the name (`Star` where none is given), written last; with `ifNone`, the Star there while the
   * server has any, whatever its name and form, and nothing made. The old form is no longer created.
   */
  readonly create: (options: {
    readonly ifNone: boolean;
    readonly name?: string | undefined;
    /** Makes a channel, with no message, where it has no folder: the channels' `ensure`. */
    readonly ensureChannel: (slug: Channel) => Effect.Effect<void, { readonly message: string }>;
  }) => Effect.Effect<Star, StarsError>;
  readonly upkeep: Effect.Effect<void>;
  readonly setRecord: (star: Star, fields: RecordFields) => Effect.Effect<Star, StarsError>;
  /** The launch hook point's guard: one open conversation per channel (monore `pult/decisions`, `star-channel-launches`). */
  readonly guardLaunch: ThreadLaunchGuard.Guard;
}

/** The Stars directory resolved to the live install's, `~/.pult/stars`, for a server whose home is not `~/.t3`. */
export class LiveStarsRefused extends Schema.TaggedError<LiveStarsRefused>()("LiveStarsRefused", {
  baseDir: Schema.String,
  directory: Schema.String,
}) {
  override get message(): string {
    return `Pult refuses the Stars at ${this.directory}: they are the live install's, and this server's home is ${this.baseDir}, not ~/.t3. Run it with a home that is not directly under ~.`;
  }
}

/**
 * `.pult/stars` beside the server's home, or under its state for a dev run on the default home.
 * A home directly under `~` other than `~/.t3` would share the live install's Stars, so it is refused.
 */
export function starsDirectory(
  config: Pick<ServerConfig.ServerConfig["Service"], "baseDir" | "stateDir">,
  home: string,
  path: Path.Path,
): Effect.Effect<string, LiveStarsRefused> {
  const baseDir = path.resolve(config.baseDir);
  const devOnDefaultHome = path.resolve(config.stateDir) === path.join(baseDir, "dev");
  const directory = devOnDefaultHome
    ? path.join(config.stateDir, STARS_DIRECTORY)
    : path.join(path.dirname(baseDir), STARS_DIRECTORY);
  const live = path.join(path.resolve(home), STARS_DIRECTORY);
  return directory === live && baseDir !== path.join(path.resolve(home), ".t3")
    ? Effect.fail(new LiveStarsRefused({ baseDir, directory }))
    : Effect.succeed(directory);
}

const isStarsError = Schema.is(StarsError);

/**
 * A conversation of the Star whose project the thread is in: a root thread tagged with its channel
 * that no fenced link started; an untagged one is no conversation of the Star. A link paired below
 * full access may launch threads into any project, but it may change only its own work
 * (`McpLinkOrigin`), so such a thread is left alone: never current, settled or transcribed.
 */
const isConversation = (thread: OrchestrationV2ThreadShell) =>
  thread.lineage.parentThreadId === null &&
  taggedChannel(thread.tags) !== undefined &&
  (thread.linkOrigin === undefined || !linkOriginIsFenced(thread.linkOrigin));

const instant = (iso: string | undefined) => {
  const parsed = iso === undefined ? undefined : DateTime.make(iso);
  return parsed?._tag === "Some" ? DateTime.toEpochMillis(parsed.value) : undefined;
};

/**
 * The sleep rule's reading of a conversation: it ends once its context reaches its channel's
 * `rotate-on-context`, and none sleeps while the shell's background work holds it, or while its latest run, which a
 * queued run does not conceal, is stopped by a usage limit; a deliberate settle or archive still
 * ends it.
 */
const wakefulnessOf = (
  records: SleepInput,
  thread: OrchestrationV2ThreadShell,
  rotateAt: RotateOnContext,
) =>
  wakefulness(records, thread.promptCacheExpiresAt, {
    rotateOnContext: rotateAt,
    pendingBackgroundTasks: thread.pendingBackgroundTasks,
    usageLimited: thread.status === "failed" && thread.lastErrorClass === "usage_limit",
  });

const sleepsOf = (state: Wakefulness) =>
  state.kind === "held"
    ? { heldBy: state.by }
    : { at: DateTime.formatIso(DateTime.makeUnsafe(state.at)) };

export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const scheduler = yield* Scheduler.Scheduler;
  const resolving = yield* Effect.context<
    | FileSystem.FileSystem
    | Path.Path
    | Digest.Digest
    | ProviderRegistry.ProviderRegistry
    | ThreadManagementService.ThreadManagementService
  >();

  const directory = yield* starsDirectory(config, yield* HostProcess.HomeDirectory, path);
  const bundleDirectory = path.dirname(directory);
  /** The form of the Star a project rooted at `root` would be, by where the root is; undefined for a root of neither directory. */
  const formOf = (root: string): StarForm | undefined => {
    const resolved = path.resolve(root);
    const parent = path.dirname(resolved);
    if (parent === directory) return "folder";
    const name = path.basename(resolved);
    return parent === bundleDirectory && name.endsWith(STAR_BUNDLE_SUFFIX) && !name.startsWith(".")
      ? "bundle"
      : undefined;
  };
  const environmentId = yield* environment.getEnvironmentId;
  const serverLock = yield* Semaphore.make(1);
  /** The lock of `locks` for the Star, made at its first use. */
  const lockIn = (locks: Map<string, Semaphore.Semaphore>, star: Star) => {
    const known = locks.get(star.id);
    if (known !== undefined) return known;
    const lock = Semaphore.makeUnsafe(1);
    locks.set(star.id, lock);
    return lock;
  };
  const starLocks = new Map<string, Semaphore.Semaphore>();
  const lockOf = (star: Star) => lockIn(starLocks, star);
  /** A Star's transcripts' own lock: they are written after its lock is released (`look`). */
  const transcriptLocks = new Map<string, Semaphore.Semaphore>();
  const random = yield* SecureRandom.SecureRandom;
  const newId = random.uuidV4();

  const readOptional = (file: string) =>
    Effect.flatMap(fs.exists(file), (there) =>
      there ? fs.readFileString(file) : Effect.undefined,
    );
  const recordFileOf = (form: StarForm) => (form === "folder" ? RECORD_FILE : HEAD_FILE);
  const parseOf = (form: StarForm) => (form === "folder" ? parseRecord : parseHead);
  const readRecordAt = (root: string, form: StarForm) =>
    Effect.map(readOptional(path.join(root, recordFileOf(form))), (text) =>
      text === undefined ? undefined : parseOf(form)(text),
    );

  /** The Stars with their projects: two folders carrying one id are no Star, and logged. */
  const find = Effect.fn("Stars.find")(
    function* () {
      const shells = yield* projects.listShells();
      const candidates = shells.flatMap((project) => {
        const form = project.archivedAt == null ? formOf(project.workspaceRoot) : undefined;
        return form === undefined ? [] : [{ project, form }];
      });
      const read = yield* Effect.forEach(
        candidates,
        ({ project, form }) =>
          Effect.map(readRecordAt(project.workspaceRoot, form), (record) =>
            record === undefined ? [] : [{ record, project, form }],
          ),
        { concurrency: 8 },
      );
      const found = read.flat();
      const byId = Map.groupBy(found, (each) => each.record.id);
      for (const [id, folders] of byId) {
        if (folders.length > 1)
          yield* Effect.logWarning("Two Star folders carry one id; neither is a Star.", {
            starId: id,
            roots: folders.map((each) => each.project.workspaceRoot),
          });
      }
      return found
        .filter((each) => byId.get(each.record.id)?.length === 1)
        .map(({ record, project, form }) => ({
          star: starOf(record, project.workspaceRoot, project.id, form),
          title: project.title,
        }));
    },
    Effect.mapError((cause) => new StarsError({ operation: "find", cause })),
  );

  const starOf = (
    record: StarRecord,
    root: string,
    projectId: ProjectId,
    form: StarForm,
  ): Star => ({
    id: record.id,
    name: record.name,
    description: record.description,
    tint: record.tint,
    created: record.created,
    defaultChannel: record.defaultChannel,
    ...(record.misnamedDefaultChannel === undefined
      ? {}
      : { misnamedDefaultChannel: record.misnamedDefaultChannel }),
    root,
    projectId,
    form,
  });

  const list = Effect.map(find(), (found) => found.map((each) => each.star));
  const get = (id: string) => Effect.map(list, (stars) => stars.find((star) => star.id === id));

  const setIcon = Effect.fn("Stars.setIcon")(function* (projectId: ProjectId) {
    yield* projects.update({
      commandId: CommandId.make(yield* newId),
      projectId,
      projectIcon: STAR_PROJECT_ICON,
    });
  });

  /** The folders of either directory that may hold a Star, with the form each would be. */
  const starFolders = Effect.gen(function* () {
    const found: Array<{ readonly root: string; readonly form: StarForm }> = [];
    for (const parent of [directory, bundleDirectory]) {
      if (!(yield* fs.exists(parent))) continue;
      for (const entry of yield* fs.readDirectoryEntries(parent)) {
        const root = path.join(parent, entry.name);
        const form = entry.type === "Directory" ? formOf(root) : undefined;
        if (form !== undefined && !entry.name.startsWith(".")) found.push({ root, form });
      }
    }
    return found;
  });

  /** Makes each folder with a record and no project a project, then keeps `AGENTS.md` (the old form's alone) and titles up; each step logged and left to the next pass where it fails. */
  const keepUp = Effect.gen(function* () {
    const owned = new Set(
      (yield* projects.listShells()).map((project) => path.resolve(project.workspaceRoot)),
    );
    for (const { root, form } of yield* starFolders) {
      if (owned.has(root)) continue;
      yield* Effect.gen(function* () {
        const record = yield* readRecordAt(root, form);
        if (record === undefined) return;
        const project = yield* projects.create({
          commandId: CommandId.make(yield* newId),
          projectId: ProjectId.make(yield* newId),
          title: starName(record),
          workspaceRoot: root,
        });
        yield* setIcon(project.id);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not adopt a Star's folder.", { root, cause }),
        ),
      );
    }
    for (const { star, title } of yield* find()) {
      yield* Effect.gen(function* () {
        const agents = path.join(star.root, AGENTS_FILE);
        // Pult writes no instructions into a bundle (design §10).
        if (star.form === "folder" && agentsOutdated(yield* readOptional(agents)))
          yield* fs.writeFileString(agents, AGENTS_TEXT);
        if (title !== starName(star))
          yield* projects.update({
            commandId: CommandId.make(yield* newId),
            projectId: star.projectId,
            title: starName(star),
          });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not keep a Star's folder up.", { starId: star.id, cause }),
        ),
      );
    }
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not keep the Stars up.", { cause })),
  );
  const upkeep = serverLock.withPermits(1)(keepUp).pipe(Effect.withSpan("Stars.upkeep"));

  const openConversations = (star: Star) =>
    Effect.map(
      threads.getShellSnapshot({ projectId: star.projectId, unsettledOnly: true }),
      (snapshot) =>
        snapshot.threads
          .filter(isConversation)
          .toSorted(
            (left, right) =>
              DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
          ),
    );

  /**
   * The project's latest settled conversations, of `channel` where it names one, the latest first;
   * with `searched`, among the project's latest that many settled threads alone.
   */
  const settledConversations = Effect.fn("Stars.settledConversations")(function* (
    star: Star,
    count: number,
    options: { readonly channel?: Channel; readonly searched?: number } = {},
  ) {
    const { channel, searched = Infinity } = options;
    const roots: OrchestrationV2ThreadShell[] = [];
    let before: { readonly settledAt: string; readonly threadId?: ThreadId } = {
      settledAt: NEWEST_SETTLED,
    };
    let read = 0;
    while (roots.length < count && read < searched) {
      const limit = Math.min(Math.max(count, SETTLED_PAGE), searched - read);
      const page = yield* threads.listOlderSettledThreads({
        before,
        projectIds: [star.projectId],
        limit,
      });
      if (page.threadIds.length === 0) break;
      read += page.threadIds.length;
      const snapshot = yield* threads.getShellSnapshot({ threadIds: page.threadIds });
      const shells = page.threadIds.flatMap((id) => {
        const shell = snapshot.threads.find((thread) => thread.id === id);
        return shell === undefined ? [] : [shell];
      });
      roots.push(
        ...shells.filter(
          (shell) =>
            isConversation(shell) && (channel === undefined || channelOf(shell) === channel),
        ),
      );
      const oldest = shells.at(-1);
      if (page.threadIds.length < limit || oldest?.settledAt == null) break;
      before = { settledAt: DateTime.formatIso(oldest.settledAt), threadId: oldest.id };
    }
    return roots.slice(0, count);
  });

  /**
   * With `requested`, a request: the deadline is waived, the holds are not; the Star's own, at the
   * end of its run, is spent by any run since or a message steered into its run after the call.
   */
  const sleepIfDue = Effect.fn("Stars.sleepIfDue")(function* (
    star: Star,
    thread: OrchestrationV2ThreadShell,
    requested: SleepRequest | undefined,
  ) {
    const records = yield* threads.getProjectThreadRecords(
      { projectId: star.projectId, threadId: thread.id },
      ["runs", "providerTurns", "runtimeRequests", "subagents"],
    );
    const latest = records.runs.toSorted((left, right) => left.ordinal - right.ordinal).at(-1);
    const rotateAt = yield* rotateOnContext(star, channelOf(thread)).pipe(
      Effect.provide(resolving),
    );
    // Read after the records, so a run they show failed on a usage limit holds it.
    const state = wakefulnessOf(
      records,
      (yield* threads.getThreadShell(thread.id)) ?? thread,
      rotateAt,
    );
    const awake: SleepOutcome = { slept: false };
    if (state.kind === "held") return { slept: false, heldBy: state.by } satisfies SleepOutcome;
    if (requested === undefined) {
      if (!asleepBy(state, DateTime.toEpochMillis(yield* DateTime.now))) return awake;
    } else if ("runId" in requested) {
      if (latest?.id !== requested.runId) return awake;
      // A message steered into the run joins it and starts no run of its own.
      const { messages } = yield* threads.getProjectThreadRecords(
        { projectId: star.projectId, threadId: thread.id },
        ["messages"],
        { messageRunIds: [requested.runId], messageRoles: ["user"] },
      );
      const calledAt = DateTime.toEpochMillis(requested.calledAt);
      if (messages.some((message) => DateTime.toEpochMillis(message.createdAt) >= calledAt))
        return awake;
    }
    // A run that began since the read refuses the settle.
    yield* threads.dispatch({
      type: "thread.settle",
      commandId: CommandId.make(yield* newId),
      threadId: thread.id,
      ...(latest === undefined ? {} : { expectedLatestRunId: latest.id }),
    });
    return { slept: true } satisfies SleepOutcome;
  });

  const label = Effect.map(environment.getDescriptor, (descriptor) => descriptor.label);

  /** Writes the transcript where it is missing, ends otherwise or is partial, and only when its text differs. */
  const keepTranscript = Effect.fn("Stars.keepTranscript")(function* (
    star: Star,
    thread: OrchestrationV2ThreadShell,
  ) {
    if (thread.settledAt === null) return;
    const file = path.join(
      star.root,
      transcriptsFolder(environmentId, channelOf(thread)),
      transcriptName(thread.createdAt, thread.id),
    );
    const existing = yield* readOptional(file);
    const head = existing === undefined ? undefined : transcriptHead(existing);
    if (
      head !== undefined &&
      !head.partial &&
      instant(head.ended) === DateTime.toEpochMillis(thread.settledAt)
    )
      return;
    const { projection } = yield* threads.getThreadSnapshot(thread.id);
    const contents = formatTranscript(projection, yield* label);
    if (contents === undefined || contents === existing) return;
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, contents);
  });

  /**
   * Sleep for each open conversation past its deadline, each failure logged; what became of each.
   * A channel with two open, which only an un-settle by hand makes, is logged: its newest is current.
   */
  const sleepDue = Effect.fn("Stars.sleepDue")(function* (star: Star, request?: SleepRequest) {
    const open = yield* openConversations(star);
    for (const [channel, conversations] of Map.groupBy(open, channelOf))
      if (conversations.length > 1)
        yield* Effect.logWarning("A Star's channel has more than one open conversation.", {
          starId: star.id,
          channel,
          current: conversations[0]?.id,
          threadIds: conversations.map((thread) => thread.id),
        });
    return yield* Effect.forEach(open, (thread) =>
      sleepIfDue(star, thread, thread.id === request?.threadId ? request : undefined).pipe(
        Effect.tapCause((cause) =>
          Effect.logWarning("Could not put a Star's conversation to sleep.", {
            starId: star.id,
            threadId: thread.id,
            cause,
          }),
        ),
        Effect.exit,
        Effect.map((exit) => ({ threadId: thread.id, exit })),
      ),
    );
  });

  /** What became of the request's conversation as `sleepDue` left it, undefined where it is not open; its failure fails. */
  const sleepRequested = Effect.fn("Stars.sleepRequested")(function* (
    star: Star,
    request: SleepRequest,
  ) {
    const outcomes = yield* sleepDue(star, request);
    const requested = outcomes.find((each) => each.threadId === request.threadId)?.exit;
    return requested === undefined ? undefined : yield* requested;
  });

  /**
   * The transcripts of the latest settled, oldest first, under the Star's transcript lock. Settled
   * threads alone, which no delivery or settle contends for. Best effort: each failure, the listing
   * of the settled threads' among them, is logged and fails nothing, since what the look did under
   * the lock (a send, a wake, a settle) has happened by then.
   */
  const keepTranscripts = Effect.fn("Stars.keepTranscripts")(
    function* (star: Star) {
      for (const thread of (yield* settledConversations(star, TRANSCRIPTS_KEPT)).toReversed())
        yield* keepTranscript(star, thread).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not write a Star's transcript.", {
              starId: star.id,
              threadId: thread.id,
              cause,
            }),
          ),
        );
    },
    (effect, star) => lockIn(transcriptLocks, star).withPermits(1)(effect),
    (effect, star) =>
      Effect.catchCause(effect, (cause) =>
        Effect.logWarning("Could not read a Star's settled conversations for its transcripts.", {
          starId: star.id,
          cause,
        }),
      ),
  );

  /**
   * A look: `locked` under the Star's lock, its sleeping part (`sleepDue`) among it, then, once the
   * lock is released, the transcripts (`keepTranscripts`), so the hold does not wait on them.
   * `locked`'s failure fails the look once the transcripts are written.
   */
  const look = Effect.fn("Stars.look")(function* <A, E, R>(
    star: Star,
    locked: Effect.Effect<A, E, R>,
  ) {
    const exit = yield* Effect.exit(lockOf(star).withPermits(1)(locked));
    yield* keepTranscripts(star);
    return yield* exit;
  });

  /** The conversations of `channel`, among `open` where the caller has read the open ones. */
  const conversationsOf = Effect.fn("Stars.conversationsOf")(function* (
    star: Star,
    channel: Channel,
    known?: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) {
    const open = known ?? (yield* openConversations(star));
    /** Its newest conversation, open or else ended among the latest settled; of any channel where it names none. */
    const newestOf = (of?: Channel) => {
      const current = open.find((thread) => of === undefined || channelOf(thread) === of);
      return current === undefined
        ? Effect.map(
            settledConversations(star, 1, {
              searched: WAKE_SEARCH,
              ...(of === undefined ? {} : { channel: of }),
            }),
            (settled) => settled[0] ?? null,
          )
        : Effect.succeed(current);
    };
    return {
      current: open.find((thread) => channelOf(thread) === channel) ?? null,
      newest: (yield* newestOf(channel)) ?? (yield* newestOf()),
    } satisfies Conversations;
  });

  /** The old form's channels, conversations per channel, refused to a bundle, so nothing of theirs is written into it. */
  const channelsOf = (star: Star) =>
    star.form === "bundle"
      ? Effect.fail(
          new StarsError({ operation: "converse", starId: star.id, cause: NO_CHANNELS(star.id) }),
        )
      : Effect.void;

  const withConversation: Stars["withConversation"] = (star, channel, use) =>
    Effect.andThen(
      channelsOf(star),
      look(
        star,
        Effect.gen(function* () {
          const conversations = yield* sleepDue(star).pipe(
            Effect.andThen(conversationsOf(star, channel)),
            Effect.mapError(
              (cause) => new StarsError({ operation: "look", starId: star.id, cause }),
            ),
          );
          return yield* use(conversations).pipe(
            Effect.provideService(HeldStarLock, star.projectId),
          );
        }),
      ),
    );

  /** A launch the guard could not decide on fails, as a delivery that cannot look does. */
  const undecided = (cause: { readonly message: string }) =>
    new ThreadLaunchGuard.ThreadLaunchRefusal({
      message: `Pult could not look at the Star this launch is for: ${cause.message}`,
    });

  const guardLaunch: Stars["guardLaunch"] = Effect.fn("Stars.guardLaunch")(
    function* (input, launch) {
      const channel = taggedChannel(input.tags);
      // What `isConversation` counts: a launched thread is a root, and a fenced link's is no conversation.
      if (
        channel === undefined ||
        (input.linkOrigin !== undefined && linkOriginIsFenced(input.linkOrigin))
      )
        return yield* launch;
      if ((yield* HeldStarLock) === input.projectId) return yield* launch;
      // A Star's project is a folder of a Stars directory; a worker's launch elsewhere reads no record.
      const star = yield* Effect.gen(function* () {
        const project = yield* projects.getShell(input.projectId);
        if (project._tag === "None" || formOf(project.value.workspaceRoot) === undefined)
          return null;
        return (yield* list).find((each) => each.projectId === input.projectId);
      }).pipe(Effect.mapError(undecided));
      if (star === null) return yield* launch;
      // A folder of a Stars directory with no Star read: its record mid-write, broken, or one id in two folders.
      if (star === undefined)
        return yield* undecided({
          message: "its folder in the Stars directory has no record Pult can read as a Star's",
        });
      if (star.form === "bundle")
        return yield* new ThreadLaunchGuard.ThreadLaunchRefusal({ message: NO_CHANNELS(star.id) });
      return yield* lockOf(star).withPermits(1)(
        Effect.gen(function* () {
          // A conversation due to sleep sleeps first, as a delivery's look puts it.
          const current = yield* sleepDue(star).pipe(
            Effect.andThen(openConversations(star)),
            Effect.map((open) => open.find((thread) => channelOf(thread) === channel)),
            Effect.mapError(undecided),
          );
          if (current !== undefined)
            return yield* new ThreadLaunchGuard.ThreadLaunchRefusal({
              message: `Star "${starName(star)}"'s channel ${channel} has an open conversation, thread ${current.id}; send to it instead.`,
            });
          return yield* launch;
        }),
      );
    },
  );

  const sleepNow: Stars["sleepNow"] = (star, request) =>
    look(star, sleepRequested(star, request)).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not look at a Star.", { starId: star.id, cause }),
      ),
      Effect.withSpan("Stars.sleepNow"),
    );

  const sleepByHand: Stars["sleepByHand"] = (star, channel = star.defaultChannel) =>
    look(
      star,
      Effect.gen(function* () {
        const current = (yield* openConversations(star)).find(
          (thread) => channelOf(thread) === channel,
        );
        if (current === undefined) return { slept: false, asleep: true } as const;
        const outcome = yield* sleepRequested(star, { threadId: current.id });
        // A conversation no longer open was settled by someone since the read: asleep all the same.
        if (outcome === undefined || outcome.slept) return { slept: true } as const;
        // The user's request waives the deadline, so only a hold leaves it awake.
        if (outcome.heldBy === undefined)
          return yield* Effect.die("A request by hand left an unheld conversation awake.");
        return { slept: false, heldBy: outcome.heldBy } as const;
      }),
    ).pipe(
      Effect.mapError((cause) => new StarsError({ operation: "look", starId: star.id, cause })),
      Effect.withSpan("Stars.sleepByHand"),
    );

  const ofThread = Effect.fn("Stars.ofThread")(function* (threadId: ThreadId) {
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new StarsError({ operation: "find", cause })));
    if (shell === null || !isConversation(shell)) return undefined;
    const star = (yield* list).find((each) => each.projectId === shell.projectId);
    return star === undefined ? undefined : { star, channel: channelOf(shell) };
  });

  /** A channel archive can contain links from its synced repository. Read only paths inside this Star. */
  const archivePath = Effect.fn("Stars.archivePath")(function* (star: Star, relative: string) {
    const candidate = path.join(star.root, relative);
    if (!(yield* fs.exists(candidate))) return undefined;
    const root = yield* fs.realPath(star.root);
    const resolved = yield* fs.realPath(candidate);
    const inside = path.relative(root, resolved);
    return inside === "" ||
      inside === ".." ||
      inside.startsWith(`..${path.sep}`) ||
      path.isAbsolute(inside)
      ? undefined
      : resolved;
  });

  /** The names of one channel's transcripts, which the fold draws. */
  const transcriptNames = Effect.fn("Stars.transcriptNames")(function* (
    star: Star,
    channel: Channel,
  ) {
    const folder = yield* archivePath(star, transcriptsFolder(environmentId, channel));
    if (folder === undefined) return [];
    return (yield* fs.readDirectory(folder)).filter(isTranscriptName).toSorted();
  });

  const view = Effect.gen(function* () {
    // The asks folder's project and the channels folder's are hidden as a Star's is (`../asks/asks.ts`,
    // `../channels/rows.ts`).
    const folders = [asksFolderOf(directory, path), channelsFolderOf(directory, path)];
    const hidden = (yield* projects.listShells())
      .filter(
        (project) =>
          isInStarFolder(path.resolve(project.workspaceRoot)) ||
          folders.includes(path.resolve(project.workspaceRoot)),
      )
      .map((project) => project.id);
    const stars = yield* Effect.forEach(yield* list, ({ misnamedDefaultChannel: _, ...star }) =>
      Effect.gen(function* () {
        // Read once for the Star. Newest first, so a channel's first is its current conversation.
        const open = yield* openConversations(star);
        const current = new Map<Channel, OrchestrationV2ThreadShell>();
        for (const thread of open)
          if (!current.has(channelOf(thread))) current.set(channelOf(thread), thread);
        const channels = yield* Effect.forEach(
          [...current].toSorted(([left], [right]) => left.localeCompare(right)),
          ([slug, thread]) =>
            Effect.gen(function* () {
              const records = yield* threads.getProjectThreadRecords(
                { projectId: star.projectId, threadId: thread.id },
                ["runs", "providerTurns", "runtimeRequests", "subagents"],
              );
              const rotateAt = yield* rotateOnContext(star, slug).pipe(Effect.provide(resolving));
              return {
                slug,
                threadId: thread.id,
                sleeps: sleepsOf(wakefulnessOf(records, thread, rotateAt)),
              } satisfies ChannelView;
            }),
        );
        const { defaultChannel } = star;
        const { newest } = yield* conversationsOf(star, defaultChannel, open);
        // Its newest conversation, ended, among the latest settled a wake searches (`WAKE_SEARCH`).
        const last =
          newest?.settledAt != null && channelOf(newest) === defaultChannel ? newest : undefined;
        // What the page's draft shows and wakes at, its first conversation's too; the page's wake tells the channel of a broken file.
        const chosen = yield* wakeChannelModel(
          star,
          defaultChannel,
          newest?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        ).pipe(Effect.provide(resolving));
        return {
          ...star,
          instructions: path.join(star.root, INSTRUCTIONS_FILE),
          channels,
          asleepSince: last?.settledAt == null ? star.created : DateTime.formatIso(last.settledAt),
          model: chosen?.selection ?? newest?.modelSelection ?? null,
          conversations: yield* transcriptNames(star, defaultChannel),
        };
      }),
    );
    return { directory, hidden, stars };
  }).pipe(
    Effect.mapError((cause) => new StarsError({ operation: "read", cause })),
    Effect.withSpan("Stars.view"),
  );

  const channelTranscripts = Effect.fn("Stars.channelTranscripts")(
    function* (star: Star, channel: Channel) {
      return yield* transcriptNames(star, channel);
    },
    (effect, star) =>
      Effect.mapError(
        effect,
        (cause) => new StarsError({ operation: "read", starId: star.id, cause }),
      ),
  );

  const channelSettings = Effect.fn("Stars.channelSettings")(
    function* (star: Star, channel: Channel) {
      const { current, newest } = yield* conversationsOf(star, channel);
      const read = yield* readChannelSettings(
        star,
        channel,
        newest?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
      ).pipe(Effect.provide(resolving));
      const fallback = newest?.modelSelection ?? null;
      // Its newest conversation, ended, among the latest settled a wake searches (`WAKE_SEARCH`).
      const last = newest?.settledAt != null && channelOf(newest) === channel ? newest : undefined;
      return {
        model: read.selection ?? fallback,
        modelFrom:
          read.selection !== null ? read.modelFrom : fallback === null ? null : "conversation",
        rotateOnContext: read.rotateOnContext,
        rotateFrom: read.rotateFrom,
        asleepSince:
          current !== null || last?.settledAt == null ? null : DateTime.formatIso(last.settledAt),
        problems: read.problems,
      } satisfies ChannelSettingsView;
    },
    (effect, star) =>
      Effect.mapError(effect, (cause) =>
        isStarsError(cause) ? cause : new StarsError({ operation: "read", starId: star.id, cause }),
      ),
  );

  /** One settings write at a time, so two read the file as the other left it. */
  const settingsLock = yield* Semaphore.make(1);
  const setChannelSettings = Effect.fn("Stars.setChannelSettings")(function* (
    star: Star,
    channel: Channel,
    changes: ChannelSettingsChanges,
  ) {
    yield* channelsOf(star);
    yield* writeChannelSettings(star.root, channel, changes).pipe(
      settingsLock.withPermits(1),
      Effect.provide(resolving),
      Effect.mapError(
        (cause) => new StarsError({ operation: "write-settings", starId: star.id, cause }),
      ),
    );
    return yield* channelSettings(star, channel);
  });

  const transcript = Effect.fn("Stars.transcript")(
    function* (star: Star, name: string, channel = star.defaultChannel) {
      if (!isChannel(channel) || !isTranscriptName(name) || /[/\\]/.test(name)) return undefined;
      const file = yield* archivePath(
        star,
        path.join(transcriptsFolder(environmentId, channel), name),
      );
      const text = file === undefined ? undefined : yield* readOptional(file);
      return text === undefined ? undefined : parseTranscript(text);
    },
    (effect, star) =>
      Effect.mapError(
        effect,
        (cause) => new StarsError({ operation: "read", starId: star.id, cause }),
      ),
  );

  const transcriptOfThread = Effect.fn("Stars.transcriptOfThread")(
    function* (star: Star, threadId: string) {
      const found: Array<Transcript & { readonly name: string }> = [];
      // Only listed names are read: the thread's id never becomes a path.
      for (const name of (yield* transcriptNames(star, star.defaultChannel)).filter((each) =>
        mayNameThread(each, threadId),
      )) {
        const entry = yield* transcript(star, name);
        if (entry?.threadId === threadId) found.push({ ...entry, name });
      }
      if (found.length > 1)
        // The writer names one file per thread: two are a bug, loud in the server's log.
        return yield* Effect.die(
          new Error(
            `Two transcripts name the thread ${threadId}: ${found.map((each) => each.name).join(", ")}`,
          ),
        );
      return found[0];
    },
    (effect, star) =>
      Effect.mapError(
        effect,
        (cause) => new StarsError({ operation: "read", starId: star.id, cause }),
      ),
  );

  /** The first folder of `.pult` with nothing at it: `base`, then `base-2` and on, with the bundle's suffix. */
  const freshRoot = Effect.fn("Stars.freshRoot")(function* (base: string) {
    for (let index = 1; ; index += 1) {
      const root = path.join(
        bundleDirectory,
        `${index === 1 ? base : `${base}-${index}`}${STAR_BUNDLE_SUFFIX}`,
      );
      if (!(yield* fs.exists(root))) return root;
    }
  });

  /**
   * Copies every file under `from` into `to`, folder by folder. Not `fs.copy`: in the packed app the
   * template is inside the app's archive, which the server reads through Electron's patched reads.
   */
  const copyTree = Effect.fn("Stars.copyTree")(function* (from: string, to: string) {
    const folders = [""];
    for (let relative = folders.pop(); relative !== undefined; relative = folders.pop()) {
      // Read first, so a template that is not there leaves no folder behind.
      const entries = yield* fs.readDirectoryEntries(path.join(from, relative));
      yield* fs.makeDirectory(path.join(to, relative), { recursive: true });
      for (const entry of entries) {
        const at = path.join(relative, entry.name);
        if (entry.type === "Directory") folders.push(at);
        else if (entry.type === "File")
          yield* fs.writeFile(path.join(to, at), yield* fs.readFile(path.join(from, at)));
        else throw new Error(`unreachable: ${path.join(from, at)} is neither a file nor a folder`);
      }
    }
  });

  const create = Effect.fn("Stars.create")(
    function* ({
      ifNone,
      name,
      ensureChannel,
    }: {
      readonly ifNone: boolean;
      readonly name?: string | undefined;
      readonly ensureChannel: (slug: Channel) => Effect.Effect<void, { readonly message: string }>;
    }) {
      yield* keepUp;
      if (ifNone) {
        const there = (yield* list).toSorted((left, right) =>
          left.created.localeCompare(right.created),
        )[0];
        if (there !== undefined) return there;
      }
      const root = yield* freshRoot(starFolder(name));
      // The template's head has an empty id, so the folder is no Star until its head is stamped.
      const { template } = yield* Toolchain.locate().pipe(Effect.provide(resolving));
      yield* copyTree(template, root);
      const head = path.join(root, HEAD_FILE);
      const stamped = withHeadFields(yield* fs.readFileString(head), {
        id: yield* newId,
        created: DateTime.formatIso(yield* DateTime.now),
        // A post as the Star is refused while its name is empty; onboarding agrees one with the user.
        name: name ?? DEFAULT_STAR_NAME,
      });
      const record = stamped === undefined ? undefined : parseHead(stamped);
      if (stamped === undefined || record === undefined)
        throw new Error(`unreachable: the template's head at ${template} takes no record`);
      yield* ensureChannel(record.defaultChannel);
      const project = yield* projects.create({
        commandId: CommandId.make(yield* newId),
        projectId: ProjectId.make(yield* newId),
        title: starName(record),
        workspaceRoot: root,
      });
      yield* setIcon(project.id);
      // Written last: the record is what makes the folder a Star.
      yield* fs.writeFileString(head, stamped);
      return starOf(record, project.workspaceRoot, project.id, "bundle");
    },
    Effect.mapError((cause) =>
      isStarsError(cause) ? cause : new StarsError({ operation: "create", cause }),
    ),
    (effect) => serverLock.withPermits(1)(effect),
  );

  const setRecord = Effect.fn("Stars.setRecord")(
    function* (star: Star, fields: RecordFields) {
      const file = path.join(star.root, recordFileOf(star.form));
      const text = yield* fs.readFileString(file);
      const written =
        star.form === "folder" ? withRecordFields(text, fields) : withHeadFields(text, fields);
      const record = written === undefined ? undefined : parseOf(star.form)(written);
      if (record?.id !== star.id)
        return yield* new StarsError({
          operation: "write-record",
          starId: star.id,
          cause: "The record no longer names this Star.",
        });
      if (written !== undefined && written !== text) yield* fs.writeFileString(file, written);
      const project = yield* projects.getShell(star.projectId);
      if (project._tag === "Some" && project.value.title !== starName(record))
        yield* projects.update({
          commandId: CommandId.make(yield* newId),
          projectId: star.projectId,
          title: starName(record),
        });
      return starOf(record, star.root, star.projectId, star.form);
    },
    (effect, star) =>
      Effect.mapError(effect, (cause) =>
        isStarsError(cause)
          ? cause
          : new StarsError({ operation: "write-record", starId: star.id, cause }),
      ),
    (effect, star) => lockOf(star).withPermits(1)(effect),
  );

  let lastPass: number | undefined;
  const pass = Effect.gen(function* () {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    if (lastPass !== undefined && now - lastPass < PASS_INTERVAL_MS) return;
    lastPass = now;
    yield* upkeep;
    for (const star of yield* list)
      yield* look(star, sleepDue(star)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not look at a Star.", { starId: star.id, cause }),
        ),
      );
  }).pipe(Effect.withSpan("Stars.pass"));
  yield* scheduler.register("pult-stars", pass);

  return {
    directory,
    bundleDirectory,
    list,
    get,
    ofThread,
    withConversation,
    sleepNow,
    sleepByHand,
    view,
    channelTranscripts,
    channelSettings,
    setChannelSettings,
    transcript,
    transcriptOfThread,
    create,
    upkeep,
    setRecord,
    guardLaunch,
  } satisfies Stars;
});
