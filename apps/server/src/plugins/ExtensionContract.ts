// oxlint-disable effecttsgo/any-unknown-in-error-context -- an extension types its own tools; here each is a Tool.Any.
/**
 * The extension contract's calls (`contract.ts`), implemented over the server's own path:
 * `tools.register` declares each tool through `McpToolAccess` and registers it with
 * `toolkitRegistration`, so upstream's checks run for an extension's calls unchanged.
 */
import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { MessageHeader, withMessageHeader } from "@t3tools/contracts/messageHeader";
import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2RunStatus,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { isProviderAvailable } from "@t3tools/contracts/server";
import { ThreadTag } from "@t3tools/contracts/threadTags";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  collectLimitAccounts,
  collectLimitNotices,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import * as Path from "effect/Path";
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- read for the names it already has; registration goes through toolkitRegistration.
import * as McpServer from "effect/ai/McpServer";
import type * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { toolkitRegistration } from "../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { fencingLinkOrigin } from "../mcp/linkOrigin.ts";
import { loadCaller } from "../mcp/threadAccess.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as OrchestrationMcp from "../mcp/OrchestratorMcpService.ts";
import * as DispatchModeLimit from "../orchestration-v2/DispatchModeLimit.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import {
  type ExtensionHost,
  HostCallError,
  type Limits,
  type Project,
  type RunOutcome,
  type Thread,
  type ThreadEvent,
  type ThreadEventAfter,
  type ThreadLaunch,
  type ThreadMessage,
  ThreadEventsPruned,
  type ToolCaller,
  type ToolHandler,
  type WaitingKind,
} from "./contract.ts";
import type { ExtensionRpc } from "./ExtensionRpc.ts";
import type { ExtensionUi } from "./ExtensionUi.ts";

const unreachable = (value: never): never => {
  throw new Error(`unreachable: ${JSON.stringify(value)}`);
};

const iso = (at: DateTime.Utc | null) => (at === null ? null : DateTime.formatIso(at));

const threadOf = (shell: OrchestrationV2ThreadShell): Thread => ({
  id: shell.id,
  projectId: shell.projectId,
  worktreePath: shell.worktreePath,
  settledAt: iso(shell.settledAt),
  archivedAt: iso(shell.archivedAt),
  deletedAt: iso(shell.deletedAt),
  title: shell.title,
  tags: shell.tags ?? [],
  status: shell.status,
  createdAt: DateTime.formatIso(shell.createdAt),
  updatedAt: DateTime.formatIso(shell.updatedAt),
  promptCacheExpiresAt: iso(shell.promptCacheExpiresAt ?? null),
});

/** The calling thread as data; both access rules have already required a thread. */
const callerOf = Effect.gen(function* () {
  const loaded = yield* loadCaller();
  const shell = loaded.caller;
  if (shell === undefined)
    return yield* Effect.die(new Error("unreachable: a call with no thread"));
  const project = yield* (yield* ProjectService.ProjectService)
    .getShell(shell.projectId)
    .pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
      ),
    );
  return {
    thread: threadOf(shell),
    folder:
      shell.worktreePath ??
      Option.getOrNull(Option.map(project, (each) => each.workspaceRoot as string)),
    fenced: fencingLinkOrigin(loaded) !== undefined,
  } satisfies ToolCaller;
});

const register = Effect.fn("ExtensionContract.register")(function* (
  name: string,
  context: Context.Context<McpServer.McpServer>,
  declared: Readonly<Record<string, Tool.Any>>,
  handlers: Readonly<Record<string, ToolHandler<Tool.Any> | undefined>>,
) {
  const tools: Array<Tool.Any> = [];
  const declarations: Record<string, unknown> = {};
  for (const tool of Object.values(declared)) {
    // An extension never replaces a built-in tool, or another extension's, by name.
    if (!tool.name.startsWith(`${name}_`))
      return yield* Effect.die(
        new Error(`Extension "${name}" registers "${tool.name}", which is not named ${name}_*.`),
      );
    // Nor one the server already has: `foo` and `foo_bar` may both name `foo_bar_x`.
    if (
      Context.get(context, McpServer.McpServer).tools.some((each) => each.tool.name === tool.name)
    )
      return yield* Effect.die(
        new Error(`Extension "${name}" registers "${tool.name}", which the server already has.`),
      );
    const handler = handlers[tool.name];
    if (handler === undefined)
      return yield* Effect.die(new Error(`Extension "${name}" has no handler for "${tool.name}".`));
    const handle = (params: unknown) =>
      Effect.flatMap(callerOf, (caller) => handler.handle(params, caller));
    declarations[tool.name] =
      handler.access === "acts-as-caller"
        ? McpToolAccess.actsAsCaller(handle)
        : handler.access === "reads-as-caller"
          ? McpToolAccess.readsAsCaller(handle)
          : unreachable(handler.access);
    tools.push(
      tool
        .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
        .setFailure(Schema.Union([tool.failureSchema, OrchestratorMcpFailure])),
    );
  }
  const checked = Toolkit.make(...tools);
  yield* Layer.build(
    toolkitRegistration(checked, McpToolAccess.toLayer(checked, declarations as never)),
  ).pipe(Effect.provide(context));
});

/** The services the contract's calls use, resolved once by the loader, so a missing one fails at startup. */
export interface Services {
  readonly threads: ThreadManagementService.ThreadManagementService["Service"];
  readonly projects: ProjectService.ProjectService["Service"];
  readonly ui: ExtensionUi["Service"];
  readonly rpc: ExtensionRpc["Service"];
  readonly events: EventSink.EventSinkV2["Service"];
  readonly eventStore: OrchestrationEventStore.OrchestrationEventStore["Service"];
  readonly providers: ProviderRegistry.ProviderRegistry["Service"];
  readonly limitSources: UsageLimitSources.UsageLimitSources["Service"];
  readonly environment: ServerEnvironment.ServerEnvironment["Service"];
  readonly random: SecureRandom.SecureRandom["Service"];
}

const failedAs =
  (call: string) =>
  (error: { readonly message: string }): HostCallError =>
    new HostCallError({ call, message: error.message });

/**
 * A failure's message; a refused command's own reason where it has one, as upstream's tools tell
 * it (`dispatchFailure`), since its message names only the command.
 */
const described = (error: unknown): string => {
  const { message, cause } = error as { readonly message?: unknown; readonly cause?: unknown };
  if (typeof cause === "string" && cause.length > 0) return cause;
  const text = typeof message === "string" ? message : String(error);
  return cause instanceof Error ? `${text} ${cause.message}` : text;
};

const decodeHeader = Schema.decodeUnknownEffect(MessageHeader);
const decodeTag = Schema.decodeEffect(ThreadTag);
const decodeTags = Schema.decodeEffect(Schema.Array(ThreadTag));
const isHostCallError = Schema.is(HostCallError);
const isThreadEventsPruned = Schema.is(ThreadEventsPruned);

const send = Effect.fn("ExtensionContract.send")(function* (
  name: string,
  threads: Services["threads"],
  message: ThreadMessage,
) {
  const failed = (text: string) => new HostCallError({ call: "threads.send", message: text });
  if (message.key === "") return yield* failed("the key is empty");
  const header =
    message.header === undefined
      ? undefined
      : yield* decodeHeader({ extension: name, ...message.header }).pipe(
          Effect.mapError((error) => failed(`the header does not decode: ${error.message}`)),
        );
  const shell = yield* threads.getThreadShell(ThreadId.make(message.threadId));
  if (shell === null) return yield* failed(`there is no thread "${message.threadId}"`);
  const id = `${name}:${message.key}`;
  if (yield* threads.hasReceipt(CommandId.make(id))) return;
  const base = {
    projectId: shell.projectId,
    threadId: shell.id,
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    mode: "queue" as const,
  };
  if ("text" in message) {
    yield* threads
      .sendToThread({
        ...base,
        text: message.text,
        attachments: [],
        ...(header === undefined ? {} : { context: withMessageHeader(undefined, header) }),
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(Effect.provideService(DispatchModeLimit.DispatchModeLimit, undefined));
    return;
  }
  const { composed } = message;
  if (composed.runtimeMode !== null || composed.interactionMode !== null)
    return yield* Effect.die(
      new Error(
        "todo: a composed message's runtime or interaction mode, which a send cannot apply",
      ),
    );
  const context =
    header === undefined ? composed.context : withMessageHeader(composed.context, header);
  // Through the intake, which claims the uploaded attachments into the thread.
  yield* ThreadMessageIntake.sendToThread({
    ...base,
    text: composed.text,
    attachments: composed.attachments,
    ...(context === undefined ? {} : { context }),
    ...(composed.model === null ? {} : { modelSelection: composed.model }),
    createdBy: "user",
    creationSource: "web",
  }).pipe(Effect.provideService(DispatchModeLimit.DispatchModeLimit, undefined));
});

/** A title or a first message as data: one line for a title, text for a message. */
const blank = (text: string) => text.trim() === "";
const oneLine = (text: string) => !blank(text) && !/[\r\n]/.test(text);

/**
 * The thread a launch by extension `name` under `key` makes or replays, known before it runs: upstream's
 * launch tool's ids for a `clientRequestId`, the caller's namespace the extension.
 */
export const launchedThreadId = Effect.fn("ExtensionContract.launchedThreadId")(function* (
  name: string,
  key: string,
) {
  // oxlint-disable-next-line effecttsgo/global-json-in-effect -- a JSON pair keeps the name apart from the key.
  const bytes = new TextEncoder().encode(JSON.stringify([name, key]));
  const digest = yield* (yield* Digest.Digest).digest(Digest.sha256, bytes);
  return ThreadId.make(`${name}:launch:${Hex.encode(digest)}`);
});

const launch = Effect.fn("ExtensionContract.launch")(function* (
  name: string,
  {
    threads,
    projects,
    providers,
    random,
  }: Pick<Services, "threads" | "projects" | "providers" | "random">,
  input: ThreadLaunch,
) {
  const failed = (text: string) => new HostCallError({ call: "threads.launch", message: text });
  if (input.key === "") return yield* failed("the key is empty");
  const path = yield* Path.Path;
  if (!path.isAbsolute(input.path))
    return yield* failed(`the path "${input.path}" is not absolute`);
  if (!oneLine(input.title)) return yield* failed("the title is not one line of text");
  if (input.message !== undefined && blank(input.message))
    return yield* failed("the message is empty; leave it out to launch the thread idle");
  const tags = yield* decodeTags(input.tags ?? []).pipe(
    Effect.mapError((error) => failed(`a tag does not decode: ${error.message}`)),
  );
  const header =
    input.header === undefined
      ? undefined
      : yield* decodeHeader({ extension: name, ...input.header }).pipe(
          Effect.mapError((error) => failed(`the header does not decode: ${error.message}`)),
        );
  const threadId = yield* launchedThreadId(name, input.key);
  const commandId = CommandId.make(threadId);

  // A key launched before replays its launch, at the model it started with, in its own folder.
  const launched = yield* threads.getThreadShell(threadId);
  const replay = launched !== null && launched.deletedAt === null ? launched : null;
  if (replay !== null) {
    const here = yield* projects.getByWorkspaceRoot(input.path);
    if (Option.isNone(here) || here.value.id !== replay.projectId)
      return yield* failed(
        `the key "${input.key}" launched thread "${replay.id}" in another folder; a retry names the same path`,
      );
  } else {
    // A new launch's model, checked as upstream's launch tool checks one, before the key is spent.
    const provider = (yield* providers.getProviders).find(
      (each) =>
        each.instanceId === input.modelSelection.instanceId &&
        each.enabled &&
        each.installed &&
        isProviderAvailable(each),
    );
    if (provider === undefined)
      return yield* failed(
        `no enabled provider "${input.modelSelection.instanceId}" runs here (models.list)`,
      );
    yield* OrchestrationMcp.requireAdvertisedModel(provider, input.modelSelection.model);
    yield* OrchestrationMcp.validateModelOptions(
      provider,
      input.modelSelection.model,
      input.modelSelection.options,
    );
    if (
      provider.supportedRuntimeModes !== undefined &&
      !provider.supportedRuntimeModes.includes(input.runtimeMode)
    )
      return yield* failed(
        `the provider "${provider.instanceId}" does not run in the mode "${input.runtimeMode}"`,
      );
  }
  const projectId = replay?.projectId ?? (yield* projectAt(name, projects, random, input.path));
  const result = yield* ThreadMessageIntake.launchThread({
    commandId,
    threadId,
    projectId,
    title: input.title,
    titleRenamed: true,
    modelSelection: replay?.modelSelection ?? input.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: input.interactionMode,
    workspaceStrategy: { type: "root" },
    ...(input.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(commandId),
            text: input.message,
            attachments: [],
            ...(header === undefined ? {} : { context: withMessageHeader(undefined, header) }),
          },
        }),
    ...(tags.length === 0 ? {} : { tags }),
    createdBy: "agent",
    creationSource: "server",
  }).pipe(Effect.provideService(DispatchModeLimit.DispatchModeLimit, undefined));
  return { threadId: result.threadId as string, resumed: result.resumed };
});

/** The project rooted at the folder, found or created; a launch that created it at once with another finds the other's. */
const projectAt = Effect.fn("ExtensionContract.projectAt")(function* (
  name: string,
  projects: Services["projects"],
  random: Services["random"],
  folder: string,
) {
  const path = yield* Path.Path;
  const bootstrap = Effect.gen(function* () {
    const { project } = yield* projects.bootstrap({
      commandId: CommandId.make(`${name}:${yield* random.uuidV4()}`),
      projectId: ProjectId.make(yield* random.uuidV4()),
      title: path.basename(folder) || folder,
      workspaceRoot: folder,
    });
    return project.id;
  });
  return yield* bootstrap.pipe(Effect.catchTags({ ProjectConflictError: () => bootstrap }));
});

/**
 * How a run that stopped ended, by upstream's run status and, for a failed run, the class of its
 * latest root provider failure (`latestRootProviderFailure`, as upstream's usage-limit recovery
 * reads it); null for a status that is no stop: still going, or `rolled_back`, which rewinds a run
 * that had already ended.
 */
const runOutcome = (
  status: OrchestrationV2RunStatus,
  failureClass: string | null,
): RunOutcome | null => {
  switch (status) {
    case "completed":
    case "interrupted":
    case "cancelled":
      return status;
    case "failed":
      return failureClass === "usage_limit" ? "limited" : "failed";
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
    case "rolled_back":
      return null;
    default:
      return unreachable(status);
  }
};

/** What a pending runtime request waits on the user for, as upstream's milestones read it; null for one only a client answers. */
const requestKind = (kind: OrchestrationV2RuntimeRequest["kind"]): WaitingKind | null => {
  switch (kind) {
    case "user_input":
    case "mcp-elicitation":
      return "question";
    case "command":
    case "file-read":
    case "file-change":
    case "permission":
      return "approval";
    case "dynamic_tool_call":
    case "auth_refresh":
      return null;
    default:
      return unreachable(kind);
  }
};

/** The thread, or a refusal naming the call. */
const shellOf = (threads: Services["threads"], call: string, id: string) =>
  threads.getThreadShell(ThreadId.make(id)).pipe(
    Effect.filterOrFail(
      (shell) => shell !== null,
      () => new HostCallError({ call, message: `there is no thread "${id}"` }),
    ),
  );

/** A command of the extension's, its id `<name>:<uuid>`. */
const newCommandId = (name: string, random: Services["random"]) =>
  Effect.map(random.uuidV4(), (id) => CommandId.make(`${name}:${id}`));

const list = Effect.fn("ExtensionContract.list")(function* (
  threads: Services["threads"],
  filter: { readonly projectId?: string; readonly tag?: string } | undefined,
) {
  const snapshot = yield* threads.getShellSnapshot({
    location: "active",
    ...(filter?.projectId === undefined ? {} : { projectId: ProjectId.make(filter.projectId) }),
  });
  return snapshot.threads
    .filter(
      (shell) =>
        isListedThreadLineage(shell.lineage) &&
        !isDelegatedAppThread(shell) &&
        (filter?.tag === undefined || (shell.tags ?? []).includes(filter.tag)),
    )
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt) ||
        right.id.localeCompare(left.id),
    )
    .map(threadOf);
});

const read = Effect.fn("ExtensionContract.read")(function* (
  threads: Services["threads"],
  { threadId, limit }: { readonly threadId: string; readonly limit: number },
) {
  if (!Number.isInteger(limit) || limit < 1)
    return yield* new HostCallError({
      call: "threads.read",
      message: `the limit ${limit} is no positive integer`,
    });
  const shell = yield* shellOf(threads, "threads.read", threadId);
  // The store's newest `limit`, oldest first.
  const { messages } = yield* threads.getThreadRecords(shell.id, ["messages"], {
    recentMessageLimit: limit,
  });
  return messages.map((message) => ({
    id: message.id,
    role: message.role,
    text: message.text,
    createdAt: DateTime.formatIso(message.createdAt),
  }));
});

const update = Effect.fn("ExtensionContract.update")(function* (
  name: string,
  { threads, random }: Pick<Services, "threads" | "random">,
  input: Parameters<ExtensionHost["threads"]["update"]>[0],
) {
  const shell = yield* shellOf(threads, "threads.update", input.threadId);
  const common = { commandId: yield* newCommandId(name, random), threadId: shell.id };
  if ("title" in input) {
    if (!oneLine(input.title))
      return yield* new HostCallError({
        call: "threads.update",
        message: "the title is not one line of text",
      });
    yield* threads.dispatch({ ...common, type: "thread.metadata.update", title: input.title });
    return;
  }
  const tag = yield* decodeTag(input.tag);
  yield* threads.dispatch({ ...common, type: "thread.tag.set", tag, tagged: input.tagged });
});

const settle = Effect.fn("ExtensionContract.settle")(function* (
  name: string,
  { threads, random }: Pick<Services, "threads" | "random">,
  threadId: string,
) {
  const shell = yield* shellOf(threads, "threads.settle", threadId);
  yield* threads.closeThread({
    action: "settle",
    commandId: yield* newCommandId(name, random),
    threadId: shell.id,
    byOwnAgent: false,
  });
});

const archive = Effect.fn("ExtensionContract.archive")(function* (
  name: string,
  { threads, random }: Pick<Services, "threads" | "random">,
  threadId: string,
) {
  const shell = yield* shellOf(threads, "threads.archive", threadId);
  yield* threads.dispatch({
    commandId: yield* newCommandId(name, random),
    threadId: shell.id,
    type: "thread.archive",
  });
});

const interrupt = Effect.fn("ExtensionContract.interrupt")(function* (
  name: string,
  { threads, random }: Pick<Services, "threads" | "random">,
  threadId: string,
) {
  const shell = yield* shellOf(threads, "threads.interrupt", threadId);
  yield* threads.interruptThread({
    projectId: shell.projectId,
    commandId: yield* newCommandId(name, random),
    threadId: shell.id,
  });
});

const THREAD_EVENTS = {
  "thread.settled": "settled",
  "thread.unsettled": "unsettled",
  "thread.archived": "archived",
  "thread.deleted": "deleted",
} as const;

/** A stored event as the thread event it tells, if any; its sequence is the event's id. */
const toldAfter = (
  threads: Services["threads"],
  { sequence, event }: OrchestrationV2StoredEvent,
): Effect.Effect<ThreadEventAfter | null, unknown> => {
  const id = String(sequence);
  const { threadId } = event;
  if (Object.hasOwn(THREAD_EVENTS, event.type))
    return Effect.succeed({
      id,
      _tag: THREAD_EVENTS[event.type as keyof typeof THREAD_EVENTS],
      threadId,
    });
  switch (event.type) {
    case "run.updated": {
      const run = event.payload;
      const told = (failureClass: string | null): ThreadEventAfter | null => {
        const outcome = runOutcome(run.status, failureClass);
        return outcome === null
          ? null
          : {
              id,
              _tag: "run-ended",
              threadId,
              runId: run.id,
              messageId: run.userMessageId,
              outcome,
            };
      };
      if (run.status !== "failed" || run.rootNodeId === null) return Effect.succeed(told(null));
      // A finished run's root error items no longer change, so a later read tells the same.
      return threads
        .getThreadRecords(threadId, ["turnItems"], {
          turnItemRunId: RunId.make(run.id),
          turnItemNodeIds: [run.rootNodeId],
        })
        .pipe(
          Effect.map(({ turnItems }) =>
            told(latestRootProviderFailure(run, turnItems)?.class ?? null),
          ),
        );
    }
    case "runtime-request.updated": {
      const request = event.payload;
      const kind = request.status === "pending" ? requestKind(request.kind) : null;
      return Effect.succeed(
        kind === null ? null : { id, _tag: "waiting", threadId, requestId: request.id, kind },
      );
    }
    case "turn-item.updated": {
      const item = event.payload;
      return Effect.succeed(
        item.type === "secret_request" && item.secretStatus === "pending"
          ? { id, _tag: "waiting", threadId, requestId: item.id, kind: "secret" }
          : null,
      );
    }
    default:
      return Effect.succeed(null);
  }
};

const CURSOR = /^(0|[1-9][0-9]{0,15})$/;

const threadEventsAfter = (
  { threads, events, eventStore }: Pick<Services, "threads" | "events" | "eventStore">,
  cursor: string,
): Stream.Stream<ThreadEventAfter, HostCallError | ThreadEventsPruned> => {
  const failed = (text: string) => new HostCallError({ call: "threadEventsAfter", message: text });
  if (!CURSOR.test(cursor)) return Stream.fail(failed(`"${cursor}" is no thread event's id`));
  const after = Number(cursor);
  return Stream.unwrap(
    Effect.gen(function* () {
      const latest = yield* events.latestSequence();
      if (after > latest)
        return Stream.fail(failed(`"${cursor}" is past the newest thread event, ${latest}`));
      // Upstream's own resume rule (`ws.ts`): a cursor at the head missed nothing; one behind what
      // the store has pruned would skip events, so it is refused.
      const prunedThrough = yield* eventStore.prunedThroughSequence;
      if (after < latest && after < prunedThrough)
        return Stream.fail(
          new ThreadEventsPruned({ cursor, prunedThrough: String(prunedThrough) }),
        );
      // Unbounded, as an internal worker's: a subscriber is never dropped under load.
      return events.stream({ afterSequence: after }).pipe(
        Stream.mapEffect((stored) => toldAfter(threads, stored)),
        Stream.filter((told): told is ThreadEventAfter => told !== null),
      );
    }),
  ).pipe(
    Stream.mapError((error) =>
      isHostCallError(error) || isThreadEventsPruned(error)
        ? error
        : failedAs("threadEventsAfter")(error as Error),
    ),
  );
};

const limitsOf = Effect.fn("ExtensionContract.limits")(function* ({
  providers,
  limitSources,
  environment,
}: Pick<Services, "providers" | "limitSources" | "environment">) {
  const descriptor = yield* environment.getDescriptor;
  const presentations: LimitPresentations = new Map([
    [
      descriptor.environmentId,
      {
        entry: { target: { label: descriptor.label } },
        serverConfig: {
          providers: yield* providers.getProviders,
          usageLimitSources: yield* limitSources.current,
        },
      },
    ],
  ]);
  return {
    accounts: collectLimitAccounts(presentations).map((account) => ({
      provider: account.driver,
      displayName: account.displayName,
      email: account.email ?? null,
      plan: account.plan ?? null,
      hub: account.sourceLabel,
      checkedAt: account.limits.checkedAt,
      windows: account.limits.windows.map((window) => ({
        id: window.id,
        kind: window.kind,
        label: window.label,
        lengthMins: window.windowDurationMins ?? null,
        usedPercent: window.usedPercent,
        resetsAt: window.resetsAt ?? null,
      })),
    })),
    notices: collectLimitNotices(presentations),
  } satisfies Limits;
});

const projectOf = (project: {
  readonly id: string;
  readonly workspaceRoot: string;
  readonly archivedAt?: string | null | undefined;
}): Project => ({
  id: project.id,
  workspaceRoot: project.workspaceRoot,
  archivedAt: project.archivedAt ?? null,
});

/** The host an extension named `name` gets; its calls run with the server's `context`. */
export const make = (
  name: string,
  dataDir: string,
  context: Context.Context<McpServer.McpServer>,
  services: Services,
): ExtensionHost => {
  const { threads, projects, ui, rpc, random } = services;
  /** A call on the server's whole context, its failures as `HostCallError`s of `call`. */
  const serving =
    (call: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, HostCallError> =>
      effect.pipe(
        Effect.provide(context as unknown as Context.Context<R>),
        Effect.mapError((error) =>
          isHostCallError(error) ? error : new HostCallError({ call, message: described(error) }),
        ),
      );
  return {
    name,
    dataDir,
    tools: {
      register: (toolkit, handlers) =>
        register(
          name,
          context,
          toolkit.tools,
          handlers as Readonly<Record<string, ToolHandler<Tool.Any>>>,
        ),
    },
    rpc: {
      register: (groupName, group, handlers) =>
        rpc.register(name, groupName, group as never, handlers as object),
    },
    threads: {
      get: (id) =>
        threads.getThreadShell(ThreadId.make(id)).pipe(
          Effect.map((shell) => (shell === null ? null : threadOf(shell))),
          Effect.mapError(failedAs("threads.get")),
        ),
      send: (message) =>
        send(name, threads, message).pipe(
          // The intake's services: the loader's context is the server's whole one.
          Effect.provide(
            context as unknown as Context.Context<Effect.Services<ReturnType<typeof send>>>,
          ),
          Effect.catchIf(
            (error) => !isHostCallError(error),
            (error) => Effect.fail(failedAs("threads.send")(error)),
          ),
        ),
      launch: (input) => launch(name, services, input).pipe(serving("threads.launch")),
      list: (filter) => list(threads, filter).pipe(serving("threads.list")),
      read: (input) => read(threads, input).pipe(serving("threads.read")),
      update: (input) => update(name, services, input).pipe(serving("threads.update")),
      settle: (threadId) => settle(name, services, threadId).pipe(serving("threads.settle")),
      archive: (threadId) => archive(name, services, threadId).pipe(serving("threads.archive")),
      interrupt: (threadId) =>
        interrupt(name, services, threadId).pipe(serving("threads.interrupt")),
    },
    threadEvents: threads.streamDomainEvents.pipe(
      Stream.filterMap((event): Result.Result<ThreadEvent, void> =>
        event.type === "run.updated"
          ? // Each update of a completed run is told: a subscriber keeps its own once.
            event.payload.status === "completed"
            ? Result.succeed({
                _tag: "run-completed",
                threadId: event.threadId,
                messageId: event.payload.userMessageId,
              })
            : Result.failVoid
          : Object.hasOwn(THREAD_EVENTS, event.type)
            ? Result.succeed({
                _tag: THREAD_EVENTS[event.type as keyof typeof THREAD_EVENTS],
                threadId: event.threadId,
              })
            : Result.failVoid,
      ),
      // Upstream's own stream fails only as the server stops; an extension's subscriber ends with it.
      Stream.catchCause(() => Stream.empty),
    ),
    threadEventsHead: () =>
      services.events
        .latestSequence()
        .pipe(Effect.map(String), Effect.mapError(failedAs("threadEventsHead"))),
    threadEventsAfter: (cursor) => threadEventsAfter(services, cursor),
    models: {
      list: () =>
        services.providers.getProviders.pipe(
          Effect.map((providers) =>
            providers
              .filter(
                (provider) =>
                  provider.enabled && provider.installed && isProviderAvailable(provider),
              )
              .map((provider) => ({
                instanceId: provider.instanceId,
                driver: provider.driver,
                displayName: provider.displayName ?? null,
                models: provider.models.map((model) => ({ id: model.slug, name: model.name })),
              })),
          ),
          serving("models.list"),
        ),
    },
    limits: {
      get: () => limitsOf(services).pipe(serving("limits.get")),
      refresh: () =>
        Effect.all([services.providers.refresh(), services.limitSources.refresh], {
          concurrency: "unbounded",
          discard: true,
        }).pipe(serving("limits.refresh")),
    },
    projects: {
      list: () =>
        projects.listShells().pipe(
          Effect.map((shells) => shells.map(projectOf)),
          Effect.mapError(failedAs("projects.list")),
        ),
      create: Effect.fn("ExtensionContract.createProject")(
        function* ({ title, workspaceRoot }) {
          const newId = random.uuidV4();
          return yield* projects.create({
            commandId: CommandId.make(yield* newId),
            projectId: ProjectId.make(yield* newId),
            title,
            workspaceRoot,
          });
        },
        Effect.map(projectOf),
        Effect.mapError(failedAs("projects.create")),
      ),
    },
    ui: {
      publish: (slot, items) => ui.publish(name, slot, items),
      onAction: (handle) => ui.onAction(name, handle),
      onSend: (handle) => ui.onSend(name, handle),
    },
  };
};
