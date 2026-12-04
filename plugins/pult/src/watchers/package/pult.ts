/**
 * The Pult extension's part of what a watcher sees: its group of calls (design §4), each answered
 * by `../pultApi.ts`, and its events, a handler's failure and a failed load (design §1 and §5).
 * Every shape is plain JSON once decoded: times are ISO strings, nothing is an Effect value.
 */
import * as Schema from "effect/Schema";
import { OpenRpc, Rpc, RpcGroup } from "effect/rpc";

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

const OnThread = { threadId: ThreadId };
const ThreadErrors = Schema.Union([NotFound, Refused]);

export const PultGroup = RpcGroup.make(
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
    },
    success: Schema.Struct({
      threadId: Schema.String,
      /** The key had launched it before: nothing was created. */
      resumed: Schema.Boolean,
    }),
    error: Refused,
  }).annotate(
    OpenRpc.Description,
    "Launch a thread at a folder, once per key, tagged as the Star's; its first message carries the watcher's name.",
  ),
  Rpc.make("threads.send", {
    payload: { key: Key, threadId: ThreadId, message: Schema.String },
    error: ThreadErrors,
  }).annotate(
    OpenRpc.Description,
    "Queue a message behind the thread's work, once per key; it carries the watcher's name.",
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
  Rpc.make("watchers.failed", { payload: Failures, success: HandlerFailed, stream: true }),
  Rpc.make("watchers.loadFailed", { payload: Failures, success: LoadFailed, stream: true }),
);

export type PultRpcs = RpcGroup.Rpcs<typeof PultGroup>;

export const pult = sources("pult", PultGroup);
