/**
 * The Pult extension's part of what a watcher sees: its group of calls (design §4), each answered
 * by `../pultApi.ts`, and its event sources (design §3): time, the watcher's own timers, this
 * server's threads, the channels' messages and the runtime's own failures (§1 and §5). Every
 * shape is plain JSON once decoded: times are ISO strings, nothing is an Effect value.
 */
import * as Schema from "effect/Schema";
import * as OpenRpc from "effect/rpc/OpenRpc";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { NotFound, Refused } from "./api.ts";
import { sources } from "./watcher.ts";

/** The event a failure is about, as it was delivered: its `data` as its source encoded it. */
export const Delivered = Schema.Struct({
  id: Schema.String,
  source: Schema.String,
  type: Schema.String,
  subject: Schema.String,
  time: Schema.String,
  data: Schema.Unknown,
});

/** A handler threw, or ran past its deadline. */
export const HandlerFailed = Schema.Struct({
  /** The Star's id. */
  star: Schema.String,
  watcher: Schema.String,
  /** The version that ran, the hash of its files. */
  version: Schema.String,
  kind: Schema.Literals(["threw", "timedOut"]),
  event: Delivered,
  error: Schema.String,
  /** 1 the first time the watcher handled this event, counting each redelivery. */
  attempt: Schema.Number,
});

/** A version of a watcher's files that did not load: the typecheck refused it, its import threw, or it is no watcher. */
export const LoadFailed = Schema.Struct({
  star: Schema.String,
  watcher: Schema.String,
  version: Schema.String,
  error: Schema.String,
  /** The version that keeps running, the last that loaded; null where none ever did. */
  running: Schema.NullOr(Schema.String),
});

/**
 * A subscription's source could not resume from its cursor, so events after it were lost and it
 * delivers from now: a thread source's cursor older than the thread events this server keeps.
 */
export const Missed = Schema.Struct({
  star: Schema.String,
  watcher: Schema.String,
  /** The subscription, as its cursor is keyed: the source's type and the filter as written. */
  subscription: Schema.String,
  error: Schema.String,
});

/** Which watchers' failures, of the watcher's own Star: one by name, else all of them. */
const Failures = { watcher: Schema.optional(Schema.String) };

/** A key: once per watcher, a call made again with it creates nothing and answers as the first did. */
const Key = Schema.NonEmptyString.annotate({
  description:
    "Once per watcher: made again with this key, the call creates nothing and answers as the first did. State the intent, `build:<task>`.",
});

const ThreadId = Schema.String.annotate({
  description: "A thread's id, as `threads.list` gives it.",
});

/** A thread as data; times are ISO strings. */
export const Thread = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  /** Its worktree; null where it runs at its project's root. */
  worktreePath: Schema.NullOr(Schema.String),
  settledAt: Schema.NullOr(Schema.String),
  archivedAt: Schema.NullOr(Schema.String),
  deletedAt: Schema.NullOr(Schema.String),
  title: Schema.String,
  tags: Schema.Array(Schema.String),
  status: Schema.String.annotate({
    description: "`idle`, or its latest run's: `running`, `waiting`, `completed`, `failed`, …",
  }),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  promptCacheExpiresAt: Schema.NullOr(Schema.String).annotate({
    description:
      "When the prompt cache of its active provider thread expires, as the server keeps it from that provider thread's latest turn; null where it keeps none (no turn there has reported a lifetime yet, as after a change of provider). A running turn shows its previous turn's.",
  }),
}).annotate({ identifier: "Thread" });

/** A project: a folder threads run in. */
export const Project = Schema.Struct({
  id: Schema.String,
  workspaceRoot: Schema.String,
  archivedAt: Schema.NullOr(Schema.String),
}).annotate({ identifier: "Project" });

/** What a thread runs on, as `models.list` names it. */
const ModelSelection = Schema.Struct({
  instanceId: Schema.String.annotate({
    description: "A provider's `instanceId` from `models.list`.",
  }),
  model: Schema.String.annotate({ description: "One of its models' `id`." }),
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({ id: Schema.String, value: Schema.Union([Schema.String, Schema.Boolean]) }),
    ),
  ),
});

const RuntimeMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);

/** A conversation message: the user's, the agent's or the system's. */
const Message = Schema.Struct({
  id: Schema.String,
  role: Schema.String,
  text: Schema.String,
  createdAt: Schema.String,
});

/** A provider this server runs, with its models. */
const ProviderModels = Schema.Struct({
  instanceId: Schema.String,
  driver: Schema.String,
  displayName: Schema.NullOr(Schema.String),
  models: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
});

/** `pult_usage_limits`'s answer. */
export const Limits = Schema.Struct({
  now: Schema.String,
  accounts: Schema.Array(
    Schema.Struct({
      provider: Schema.String,
      displayName: Schema.NullOr(Schema.String),
      email: Schema.NullOr(Schema.String),
      plan: Schema.NullOr(Schema.String),
      hub: Schema.NullOr(Schema.String),
      /** When its limits were read: more than fifteen minutes before `now` means no current numbers. */
      checkedAt: Schema.String,
      windows: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          kind: Schema.String,
          label: Schema.String,
          lengthMins: Schema.NullOr(Schema.Number),
          usedPercent: Schema.Number,
          resetsAt: Schema.NullOr(Schema.String),
          /** The share of the window's time gone, Monday to Friday for a window of a day or longer; null without a reset or a length. */
          evenPercent: Schema.NullOr(Schema.Number),
          /** Over 95% used, or more than 5 points past `evenPercent`. */
          warning: Schema.Boolean,
        }),
      ),
    }),
  ),
  notices: Schema.Array(Schema.String),
});

/** An inline tool of the watcher's on a launch: `tool`, or `tool.with(bound)`. */
const ToolRef = Schema.Struct({
  name: Schema.String,
  bound: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
});

/** The tools a launched thread gets: every tool of the server's, or only those named, none where empty. */
const Tools = Schema.Union([
  Schema.Literal("all"),
  Schema.Array(Schema.Union([Schema.String, ToolRef])),
]).annotate({
  description:
    "`all`, every tool of the server's; or a list, which may be empty: a server tool by its name, an inline tool of the watcher's by its `tool` or `tool.with(bound)`. A harness's own tools (shell, edits) are not trimmed.",
});

const OnThread = { threadId: ThreadId };
const ThreadErrors = Schema.Union([NotFound, Refused]);

/** A thread event naming its thread. */
const ThreadEvent = Schema.Struct(OnThread);

/**
 * A time rule, as a schedule's front matter writes it (`star-schedules`): an IANA `timezone` with
 * `time` (`"09:00"`) every day, on `days` or once on a `date` (`"2026-12-24"`), or with `every`,
 * counted from midnight in the zone. The runtime refuses at load a rule a schedule could not be.
 */
const Time = {
  timezone: Schema.String,
  time: Schema.optional(Schema.String),
  days: Schema.optional(
    Schema.Array(Schema.Literals(["mon", "tue", "wed", "thu", "fri", "sat", "sun"])),
  ),
  date: Schema.optional(Schema.String),
  every: Schema.optional(
    Schema.Literals(["15m", "30m", "1h", "2h", "3h", "4h", "6h", "8h", "12h"]),
  ),
};

/** A due time came: the event's `time` is the instant it was due, after downtime its latest missed one. */
const Due = Schema.Struct({ due: Schema.String });

/** How a run stopped. */
const Outcome = Schema.Literals(["completed", "failed", "interrupted", "cancelled", "limited"]);

/** What a thread waits on the user for. */
const WaitingKind = Schema.Literals(["approval", "question", "secret"]);

/** A run stopped; `messageId` the message it started from. Told again for each update of the run. */
const RunEnded = Schema.Struct({
  threadId: Schema.String,
  runId: Schema.String,
  messageId: Schema.String,
  outcome: Outcome,
});

/** A request of the thread's waits on the user. Told again for each update while it is pending. */
const Waiting = Schema.Struct({
  threadId: Schema.String,
  requestId: Schema.String,
  kind: WaitingKind,
});

/** A channel's slug, which names its folder, `.pult/channels/<slug>.channel/`. */
const ChannelSlug = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,50}$/u)).annotate({
  description:
    "A channel's slug: lowercase letters, digits and hyphens, starting with a letter or a digit, up to 51 characters.",
});

/** A message posted to a channel, whoever wrote it; the event's `subject` is its channel, its `time` when it was written. */
const Posted = Schema.Struct({
  channel: Schema.String,
  /** The message's file; its name, `<UTC time>-<author>.md`, orders it among the channel's. */
  file: Schema.String,
  author: Schema.String.annotate({
    description: "A person by username, or a Star as `<username>+<star>`.",
  }),
  thread: Schema.NullOr(Schema.String).annotate({
    description:
      "The thread that wrote it, or that a watcher posted for; null for one no thread wrote, the user's from the page and a watcher's of its own.",
  }),
  environment: Schema.NullOr(Schema.String).annotate({
    description:
      "The environment of the thread that wrote it, whose thread ids mean something only there; null where no thread wrote it, and for a message written before Pult recorded it.",
  }),
  /** Its text, its front matter left out. */
  text: Schema.String,
});

const INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))$/u;

/** A date, a time of day and an offset the calendar has: no February 30th, no 24:00, which a parse would roll over. */
const isOnCalendar = (at: string) => {
  const [, ...parts] = INSTANT.exec(at) ?? [];
  if (parts.length === 0) return false;
  const [year, month, day, hour, minute, second, offsetHours, offsetMinutes] = parts.map((part) =>
    Number(part ?? 0),
  ) as [number, number, number, number, number, number, number, number];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= days &&
    hour < 24 &&
    minute < 60 &&
    second < 60 &&
    offsetHours < 24 &&
    offsetMinutes < 60
  );
};

/** An instant with its offset, as `new Date().toISOString()` writes it: `2026-12-24T09:00:00Z`. */
const Instant = Schema.String.check(
  Schema.makeFilter(isOnCalendar, {
    expected: "an ISO instant with its offset, `2026-12-24T09:00:00Z`",
  }),
);

/** A timer's data: what the watcher hands itself, back on `timers.due`. */
const TimerData = Schema.Record(Schema.String, Schema.Json);

/** The watcher's own Star. */
const Star = Schema.Struct({
  id: Schema.String,
  name: Schema.String.annotate({
    description: 'Its name as Pult shows it: "Star" where its record names none.',
  }),
  folder: Schema.String.annotate({
    description: "The Star's folder, absolute: its watchers' and its files' folder.",
  }),
}).annotate({ identifier: "Star" });

export const PultGroup = RpcGroup.make(
  Rpc.make("star.get", { success: Star }).annotate(
    OpenRpc.Description,
    "The watcher's own Star: its id, its name and its folder.",
  ),
  Rpc.make("threads.launch", {
    payload: {
      key: Key,
      path: Schema.String.annotate({
        description:
          "An absolute folder on the server's disk: the thread runs at its root, in the project rooted there, found or created.",
      }),
      title: Schema.String,
      message: Schema.optional(
        Schema.String.annotate({ description: "Its first message; none launches it idle." }),
      ),
      modelSelection: ModelSelection,
      runtimeMode: RuntimeMode,
      interactionMode: Schema.optional(Schema.Literals(["default", "plan"])),
      tags: Schema.optional(
        Schema.Array(Schema.String).annotate({
          description:
            "Beside the Star's own, which every thread a watcher launches carries; a tag of Pult's, `pult:…`, is refused.",
        }),
      ),
      tools: Tools,
    },
    success: Schema.Struct({
      threadId: Schema.String,
      /** The key had launched it before: nothing was created. */
      resumed: Schema.Boolean,
    }),
    error: Refused,
  }).annotate(
    OpenRpc.Description,
    "Launch a thread at a folder, once per key, tagged as the Star's; its first message reaches the model as written, and the page names the watcher over it.",
  ),
  Rpc.make("threads.send", {
    payload: { key: Key, threadId: ThreadId, message: Schema.String },
    error: ThreadErrors,
  }).annotate(
    OpenRpc.Description,
    "Queue a message behind the thread's work, once per key; it reaches the model as written, and the page names the watcher over it.",
  ),
  Rpc.make("threads.get", {
    payload: OnThread,
    success: Schema.NullOr(Thread),
    error: Refused,
  }).annotate(OpenRpc.Description, "The thread, or null for an id of none."),
  Rpc.make("threads.list", {
    payload: {
      projectId: Schema.optional(Schema.String),
      tag: Schema.optional(
        Schema.String.annotate({
          description: "Only threads carrying this tag, by exact spelling.",
        }),
      ),
    },
    success: Schema.Array(Thread),
    error: Refused,
  }).annotate(OpenRpc.Description, "The threads not archived, newest change first."),
  Rpc.make("threads.read", {
    payload: {
      threadId: ThreadId,
      limit: Schema.optional(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })).annotate({
          description: "How many of the newest messages, 20 where unset.",
        }),
      ),
    },
    success: Schema.Array(Message),
    error: ThreadErrors,
  }).annotate(OpenRpc.Description, "The thread's newest messages, oldest first."),
  Rpc.make("threads.update", {
    payload: Schema.Union([
      Schema.Struct({ threadId: ThreadId, action: Schema.Literal("rename"), title: Schema.String }),
      Schema.Struct({
        threadId: ThreadId,
        action: Schema.Literal("tag"),
        tag: Schema.String,
        /** true sets the tag, false removes it. */
        tagged: Schema.Boolean,
      }),
    ]),
    error: ThreadErrors,
  }).annotate(OpenRpc.Description, "Rename the thread, or set or remove one tag."),
  Rpc.make("threads.settle", { payload: OnThread, error: ThreadErrors }).annotate(
    OpenRpc.Description,
    "Settle the thread, as the user does: at once, or once its turn ends.",
  ),
  Rpc.make("threads.archive", { payload: OnThread, error: ThreadErrors }).annotate(
    OpenRpc.Description,
    "Archive the thread.",
  ),
  Rpc.make("threads.interrupt", { payload: OnThread, error: ThreadErrors }).annotate(
    OpenRpc.Description,
    "Interrupt the thread's newest running turn; nothing when it is idle.",
  ),
  Rpc.make("projects.list", { success: Schema.Array(Project), error: Refused }).annotate(
    OpenRpc.Description,
    "Every project of this server.",
  ),
  Rpc.make("projects.create", {
    payload: {
      key: Key,
      title: Schema.String,
      workspaceRoot: Schema.String.annotate({
        description: "An absolute folder on the server's disk, which no project has yet.",
      }),
    },
    success: Project,
    error: Refused,
  }).annotate(
    OpenRpc.Description,
    "Create a project of a folder, once per key; a folder another project has is refused.",
  ),
  Rpc.make("models.list", { success: Schema.Array(ProviderModels), error: Refused }).annotate(
    OpenRpc.Description,
    "The providers this server can run, enabled and available, with their models.",
  ),
  Rpc.make("limits.get", { success: Limits, error: Refused }).annotate(
    OpenRpc.Description,
    "This server's usage limits, as `pult_usage_limits` tells a thread: refreshed first when any is older than five minutes.",
  ),
  Rpc.make("channels.post", {
    payload: {
      key: Key,
      channel: ChannelSlug.annotate({
        description: "The channel's slug; a slug with no channel yet creates it.",
      }),
      text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(120000)).annotate({
        description: "The message, in Markdown, up to 120000 characters and not blank.",
      }),
      thread: Schema.optional(
        Schema.Struct({
          id: Schema.String.check(Schema.isNonEmpty()),
          environment: Schema.String.check(Schema.isNonEmpty()).annotate({
            description:
              "The thread's environment: an inline tool's event names it in its `source`, `pult@<environment>`.",
          }),
        }),
      ).annotate({
        description:
          "The thread the message is written for, as a reply it made through an inline tool: the message names it and its environment, as a thread's own post does, and the event tells them. Omitted, the message names no thread.",
      }),
    },
    success: Schema.Struct({
      /** The message's file: its name orders it among the channel's. */
      file: Schema.String,
    }),
    error: Refused,
  }).annotate(
    OpenRpc.Description,
    "Post a message to a channel, once per key, written as the Star (`<username>+<star>`); it wakes and starts nothing, and the channel's watchers hear it as an event.",
  ),
  Rpc.make("timers.set", {
    payload: {
      key: Key,
      at: Instant.annotate({
        description:
          "When it is due: an ISO instant with its offset. One already past is due at once.",
      }),
      data: TimerData.annotate({
        description: "What `timers.due` hands the watcher back, as its event's `data`.",
      }),
    },
    error: Refused,
  }).annotate(
    OpenRpc.Description,
    "Set a timer, once per key: `timers.due` tells this watcher of it once, within five seconds of `at`, or at the first chance after the server was down. It cannot be cancelled, and no call lists timers: a stale one fires and its handler finds nothing to do.",
  ),
  Rpc.make("events.redeliver", {
    payload: {
      failure: Schema.String.annotate({
        description: "The `id` of a `pult.watchers.failed` event of this Star.",
      }),
    },
    error: Schema.Union([NotFound, Refused]),
  }).annotate(
    OpenRpc.Description,
    "Deliver the event a handler failed on to the failed watcher again, after the handler running now; it arrives out of order. It returns once the event is queued, and a restart before it runs loses it.",
  ),
  Rpc.make("time", { payload: Time, success: Due, stream: true }),
  Rpc.make("threads.settled", { payload: {}, success: ThreadEvent, stream: true }),
  Rpc.make("threads.unsettled", { payload: {}, success: ThreadEvent, stream: true }),
  Rpc.make("threads.archived", { payload: {}, success: ThreadEvent, stream: true }),
  Rpc.make("threads.deleted", { payload: {}, success: ThreadEvent, stream: true }),
  Rpc.make("threads.runEnded", {
    payload: { outcome: Schema.optional(Outcome) },
    success: RunEnded,
    stream: true,
  }),
  Rpc.make("threads.waiting", {
    payload: { kind: Schema.optional(WaitingKind) },
    success: Waiting,
    stream: true,
  }),
  Rpc.make("channels.posted", {
    payload: { channel: Schema.optional(ChannelSlug) },
    success: Posted,
    stream: true,
  }),
  Rpc.make("timers.due", { payload: {}, success: TimerData, stream: true }).annotate(
    OpenRpc.Description,
    "Each timer this watcher set, once, as it falls due: `subject` its key, `time` its instant, `data` what `timers.set` was given. A timer waits while the watcher has no handler on this source; a new handler hears only the timers not told before it.",
  ),
  Rpc.make("watchers.failed", { payload: Failures, success: HandlerFailed, stream: true }),
  Rpc.make("watchers.loadFailed", { payload: Failures, success: LoadFailed, stream: true }),
  Rpc.make("watchers.missed", { payload: Failures, success: Missed, stream: true }),
);

export type PultRpcs = RpcGroup.Rpcs<typeof PultGroup>;

export const pult = sources("pult", PultGroup);
