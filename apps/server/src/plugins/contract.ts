/**
 * The extension contract, version 2: everything an extension can name. Only data crosses it, never
 * a server service, a `Context` or an MCP module; an addition does not bump `CONTRACT` (monore
 * `pult/decisions`, `extension-contract`; docs/internals/plugins.md).
 */
import type {
  ExtensionComposed,
  ExtensionSlot,
  ExtensionSlotItem,
} from "@t3tools/contracts/extensionUi";
import type { MessageHeaderCaption } from "@t3tools/contracts/messageHeader";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import type * as Tool from "effect/ai/Tool";
import type * as Toolkit from "effect/ai/Toolkit";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";

/** The contract number this server serves; an extension's `extension.json` names the one it was built against. */
export const CONTRACT = 2;

/** `<home>/plugins/<name>/extension.json`, beside `main.mjs`, read before any of the extension's code runs. */
export const Manifest = Schema.Struct({
  /** The extension's own version, listed and never interpreted. */
  version: Schema.String,
  contract: Schema.Number,
  /** The Effect version the extension compiled against, `x.y.z`. */
  effect: Schema.String,
});
export type Manifest = typeof Manifest.Type;

/** A thread as data; times are ISO strings. */
export const Thread = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  settledAt: Schema.NullOr(Schema.String),
  archivedAt: Schema.NullOr(Schema.String),
  deletedAt: Schema.NullOr(Schema.String),
  title: Schema.String,
  tags: Schema.Array(Schema.String),
  /** `idle`, or its latest run's status, upstream's (`OrchestrationV2ShellThreadStatus`). */
  status: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  /** When its active provider thread's prompt cache expires, as the server keeps it (`promptCacheExpiresAt` on upstream's shell); null where it keeps none. */
  promptCacheExpiresAt: Schema.NullOr(Schema.String),
});
export type Thread = typeof Thread.Type;

/** A project as data; `archivedAt` an ISO string. */
export const Project = Schema.Struct({
  id: Schema.String,
  workspaceRoot: Schema.String,
  archivedAt: Schema.NullOr(Schema.String),
});
export type Project = typeof Project.Type;

/**
 * A message into a thread (`threads.send`): the extension's own `text`, or the user's message,
 * `composed`, its attachments claimed into the thread and a model it names applied.
 */
export type ThreadMessage = {
  readonly threadId: string;
  /** Non-empty: the message's command and id are `<name>:<key>`, and a key sent again sends nothing. */
  readonly key: string;
  /** The line its agent reads above the text, one line (none, and it reads the text as sent), and the caption the page draws over it; the server names the extension in it. */
  readonly header?: { readonly line?: string; readonly caption: MessageHeaderCaption | null };
} & ({ readonly text: string } | { readonly composed: Composed });

/**
 * A new thread (`threads.launch`), at the root of the folder `path` through the project rooted
 * there, found or created; its command and id derive from the extension's name and `key`, so a key
 * launched again creates nothing and answers the first launch's thread.
 */
export interface ThreadLaunch {
  /** Non-empty: what upstream's launch tool takes as `clientRequestId`. */
  readonly key: string;
  /** An absolute path of a folder on the server's disk. */
  readonly path: string;
  readonly title: string;
  /** Its first message, the extension's own; none launches the thread idle. */
  readonly message?: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** Set as it is created, each one line of at most 64 characters. */
  readonly tags?: ReadonlyArray<string>;
  /** The line its agent reads above `message` (none, and it reads the message as sent), and the caption the page draws over it; the server names the extension in it. */
  readonly header?: { readonly line?: string; readonly caption: MessageHeaderCaption | null };
}

/** A conversation message as data: the user's, the agent's or the system's; `createdAt` ISO. */
export interface ThreadMessageRead {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly createdAt: string;
}

/** How a run stopped (`run-ended`). */
export type RunOutcome = "completed" | "failed" | "interrupted" | "cancelled" | "limited";

/** What a thread waits on the user for (`waiting`). */
export type WaitingKind = "approval" | "question" | "secret";

/** A provider this server runs, with its models (`models.list`). */
export interface ProviderModels {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName: string | null;
  readonly models: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

/** A usage window of an account (`limits.get`), upstream's; `resetsAt` ISO. */
export interface LimitWindow {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly lengthMins: number | null;
  readonly usedPercent: number;
  readonly resetsAt: string | null;
}

/** The usage limits this server holds, per provider account and usage hub, as upstream collects them. */
export interface Limits {
  readonly accounts: ReadonlyArray<{
    readonly provider: string;
    readonly displayName: string | null;
    readonly email: string | null;
    readonly plan: string | null;
    readonly hub: string | null;
    readonly checkedAt: string;
    readonly windows: ReadonlyArray<LimitWindow>;
  }>;
  readonly notices: ReadonlyArray<string>;
}

/** What befell a thread, from upstream's committed events, live from the subscription on. */
export type ThreadEvent =
  | { readonly _tag: "settled" | "unsettled" | "archived" | "deleted"; readonly threadId: string }
  /** A run ended completed, told for each of its updates since, so perhaps more than once; `messageId` its `userMessageId`, the message it started from (a steer's or a continuation's run names another). */
  | { readonly _tag: "run-completed"; readonly threadId: string; readonly messageId: string };

/**
 * A thread event told after a cursor (`threadEventsAfter`): `id`, opaque, is the cursor that
 * resumes after it, as is `threadEventsHead`'s. A source may repeat itself: `run-ended` is told for each update of a stopped
 * run, `waiting` for each update of a request still pending.
 */
export type ThreadEventAfter = { readonly id: string } & (
  | { readonly _tag: "settled" | "unsettled" | "archived" | "deleted"; readonly threadId: string }
  /** A run stopped; `messageId` its `userMessageId`, as `run-completed`'s. */
  | {
      readonly _tag: "run-ended";
      readonly threadId: string;
      readonly runId: string;
      readonly messageId: string;
      readonly outcome: RunOutcome;
    }
  /** A request of the thread's waits on the user. */
  | {
      readonly _tag: "waiting";
      readonly threadId: string;
      readonly requestId: string;
      readonly kind: WaitingKind;
    }
);

/** Who calls a tool: always a thread, since no extension tool is offered to an outside client. */
export const ToolCaller = Schema.Struct({
  thread: Thread,
  /** The thread's worktree, else its project's root; null when the project is gone. */
  folder: Schema.NullOr(Schema.String),
  /** Whether work a fenced link started made the call. */
  fenced: Schema.Boolean,
});
export type ToolCaller = typeof ToolCaller.Type;

/** Upstream's two rules for a tool acting as, or reading as, its calling thread. */
export const ToolAccess = Schema.Literals(["acts-as-caller", "reads-as-caller"]);
export type ToolAccess = typeof ToolAccess.Type;

export interface ToolHandler<T extends Tool.Any> {
  readonly access: ToolAccess;
  readonly handle: (
    params: Tool.Parameters<T>,
    caller: ToolCaller,
  ) => Effect.Effect<Tool.Success<T>, Tool.Failure<T>>;
}

export type ToolHandlers<Tools extends Record<string, Tool.Any>> = {
  readonly [Name in keyof Tools]: ToolHandler<Tools[Name]>;
};

/** A call's handler: its payload to its result, a stream for an event source, needing no service. */
export type RpcHandler<R extends Rpc.Any> = (
  payload: Rpc.Payload<R>,
) => Rpc.Success<R> extends Stream.Stream<infer A, infer E, infer _>
  ? Stream.Stream<A, E | Rpc.Error<R>>
  : Effect.Effect<Rpc.Success<R>, Rpc.Error<R>>;

/** A group's handlers, one per call, by its tag. */
export type RpcHandlers<Rpcs extends Rpc.Any> = {
  readonly [R in Rpcs as R["_tag"]]: RpcHandler<R>;
};

/** A call of the host refused: what was called, and why. */
export class HostCallError extends Schema.TaggedError<HostCallError>()("HostCallError", {
  call: Schema.String,
  message: Schema.String,
}) {}

/**
 * `threadEventsAfter`'s refusal of a cursor behind what the server has pruned: upstream keeps its
 * stored events about a day, so the events after `cursor` are no longer all there.
 */
export class ThreadEventsPruned extends Schema.TaggedError<ThreadEventsPruned>()(
  "ThreadEventsPruned",
  {
    cursor: Schema.String,
    /** The id through which the server has pruned its events. */
    prunedThrough: Schema.String,
  },
) {}

/** An action handler's refusal, its message shown to the user. */
export class ActionRefused extends Schema.TaggedError<ActionRefused>()("ActionRefused", {
  message: Schema.String,
}) {}

/** A send handler's refusal, its message the composer's error; the composer keeps its content. */
export class SendRefused extends Schema.TaggedError<SendRefused>()("SendRefused", {
  message: Schema.String,
}) {}

/** The slots an extension publishes into, and their items' shapes (`@t3tools/contracts`'s `extensionUi.ts`). */
export type Slot = ExtensionSlot;
export type SlotItem<S extends Slot> = ExtensionSlotItem<S>;
export type Composed = ExtensionComposed;

/** What a click on an item's action tells its extension. */
export interface UiAction {
  readonly slot: Slot;
  readonly key: string;
  readonly action: string;
  /** The action's input, ISO 8601 for an instant; undefined for an action with none. */
  readonly value: string | undefined;
}

/** What a page's reply box's Send hands its extension. */
export interface UiSend {
  readonly slot: Slot;
  readonly key: string;
  /** The `file` of the last turn the page showed at the Send, with none before it unread; `""` from a page with no turns. */
  readonly last: string;
  readonly message: Composed;
}

/** What `activate` gets. */
export interface ExtensionHost {
  readonly name: string;
  /** `<stateDir>/plugins/<name>/`, made before `activate`. */
  readonly dataDir: string;
  readonly tools: {
    /**
     * Registers a toolkit of tools declared with no `dependencies`, each named `<name>_*`, on the
     * server's MCP server, for the activation's scope. Every tool is offered to threads and never
     * to an outside client.
     */
    readonly register: <Tools extends Record<string, Tool.Any>>(
      toolkit: Toolkit.Toolkit<Tools>,
      handlers: ToolHandlers<Tools>,
    ) => Effect.Effect<void, never, Scope.Scope>;
  };
  readonly rpc: {
    /**
     * Registers what watchers can call of the extension, an Effect RPC group, under `name`, unique
     * on the server, with a handler per call, for the activation's scope. A taken or malformed name,
     * a call missing its handler, and a group no watcher's API can hold fail the registration.
     */
    readonly register: <Rpcs extends Rpc.Any>(
      name: string,
      group: RpcGroup.RpcGroup<Rpcs>,
      handlers: RpcHandlers<Rpcs>,
    ) => Effect.Effect<void, never, Scope.Scope>;
  };
  readonly threads: {
    /** The thread, or null for an id of none. */
    readonly get: (id: string) => Effect.Effect<Thread | null, HostCallError>;
    /** A message queued behind the thread's work, under no mode ceiling: the extension's own as an agent's from the server, the user's as from the web. */
    readonly send: (message: ThreadMessage) => Effect.Effect<void, HostCallError>;
    /** A thread launched at a folder's root under no mode ceiling, `resumed` when its key had launched it before. */
    readonly launch: (
      launch: ThreadLaunch,
    ) => Effect.Effect<{ readonly threadId: string; readonly resumed: boolean }, HostCallError>;
    /** The listed threads that are not archived, newest change first: one project's, and only those tagged `tag`, when given. */
    readonly list: (filter?: {
      readonly projectId?: string;
      readonly tag?: string;
    }) => Effect.Effect<ReadonlyArray<Thread>, HostCallError>;
    /** The thread's last `limit` conversation messages, a positive integer, oldest first. */
    readonly read: (input: {
      readonly threadId: string;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<ThreadMessageRead>, HostCallError>;
    /** Renames the thread, or sets (`tagged`) or removes one tag. */
    readonly update: (
      input: { readonly threadId: string } & (
        | { readonly title: string }
        | { readonly tag: string; readonly tagged: boolean }
      ),
    ) => Effect.Effect<void, HostCallError>;
    /** Settles the thread, as the user does: at once, or once its turn ends. */
    readonly settle: (threadId: string) => Effect.Effect<void, HostCallError>;
    readonly archive: (threadId: string) => Effect.Effect<void, HostCallError>;
    /** Interrupts the thread's newest running turn; nothing when it is idle. */
    readonly interrupt: (threadId: string) => Effect.Effect<void, HostCallError>;
  };
  /** Each thread settled, un-settled, archived or deleted, and each run completed; each subscriber its own. */
  readonly threadEvents: Stream.Stream<ThreadEvent>;
  /** The cursor of now: the id the next thread event is told after. */
  readonly threadEventsHead: () => Effect.Effect<string, HostCallError>;
  /**
   * The thread events after `cursor`, an event's id or the head's, from the server's stored events,
   * then live. A cursor that is no number or is past the head fails the stream with a
   * `HostCallError`, and one behind the events upstream has pruned (it keeps about a day) with
   * `ThreadEventsPruned`: it never skips events silently.
   */
  readonly threadEventsAfter: (
    cursor: string,
  ) => Stream.Stream<ThreadEventAfter, HostCallError | ThreadEventsPruned>;
  readonly models: {
    /** The enabled providers this server can run, with their models. */
    readonly list: () => Effect.Effect<ReadonlyArray<ProviderModels>, HostCallError>;
  };
  readonly limits: {
    /** What the server holds now, however old. */
    readonly get: () => Effect.Effect<Limits, HostCallError>;
    /** Reads the providers' and hubs' limits again, as the Limits shelf's Refresh does. */
    readonly refresh: () => Effect.Effect<void, HostCallError>;
  };
  readonly projects: {
    readonly list: () => Effect.Effect<ReadonlyArray<Project>, HostCallError>;
    /** A new project of the folder, its id minted by the server. */
    readonly create: (input: {
      readonly title: string;
      readonly workspaceRoot: string;
    }) => Effect.Effect<Project, HostCallError>;
  };
  /**
   * The page's UI slots. What is published is state: a reconnect or a second page gets the whole
   * set, and it goes when the activation's scope closes. An action or a send that declares `then`
   * publishes its item's new state from its handler: the page draws it so from the click until that
   * publish. The order of a publish and an answer on the socket is not promised.
   */
  readonly ui: {
    /** Replaces the extension's whole list for `slot`; a malformed item, a key repeated in it or an item the page cannot draw (a `then`, a page) fails the call. */
    readonly publish: <S extends Slot>(
      slot: S,
      items: ReadonlyArray<SlotItem<S>>,
    ) => Effect.Effect<void, HostCallError>;
    /** At `activate`, once: every action of the extension's items. */
    readonly onAction: (
      handle: (action: UiAction) => Effect.Effect<void, ActionRefused>,
    ) => Effect.Effect<void, HostCallError>;
    /** At `activate`, once: every send of a page's reply box among the extension's items. */
    readonly onSend: (
      handle: (send: UiSend) => Effect.Effect<void, SendRefused>,
    ) => Effect.Effect<void, HostCallError>;
  };
}

/** What an activation may use besides its host: its scope, and the files of the server's disk. */
export type ExtensionServices = Scope.Scope | FileSystem.FileSystem | Path.Path;

/** `main.mjs` exports `activate`; anything but an Effect from it fails the load. */
export type Activate = (host: ExtensionHost) => Effect.Effect<unknown, unknown, ExtensionServices>;
