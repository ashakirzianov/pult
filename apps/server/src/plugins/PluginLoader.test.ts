import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExtensionShelfRow } from "@t3tools/contracts/extensionUi";
import { messageHeaderOf } from "@t3tools/contracts/messageHeader";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import effectPackage from "effect/package.json" with { type: "json" };

import { v2ThreadShell } from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import { layerInProcessMcpServer } from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { UsageLimitSources } from "../usage/UsageLimitSources.ts";
import * as ExtensionRpc from "./ExtensionRpc.ts";
import * as ExtensionUi from "./ExtensionUi.ts";
import * as PluginLoader from "./PluginLoader.ts";

/** Fixture extensions import the entry by path: vitest serves them, not Node's resolver. */
const HOST_IMPORT = new URL("../extensionHost.ts", import.meta.url).href;

declare global {
  var __pluginLoaderTestEvents: Array<string> | undefined;
}

const events = (): Array<string> => (globalThis.__pluginLoaderTestEvents ??= []);

const PROJECT = ProjectId.make("project-1");
const THREAD = ThreadId.make("thread-1");
const PROVIDER = ProviderInstanceId.make("codex");

/** What the fakes recorded: each message sent into a thread, each project created, each launch, command and refresh. */
const recorded = {
  sent: [] as Array<Record<string, unknown>>,
  projects: [] as Array<{ id: string; workspaceRoot: string; archivedAt: string | null }>,
  launches: [] as Array<Record<string, unknown>>,
  commands: [] as Array<Record<string, unknown>>,
  refreshes: 0,
};

const shellOf = (fields: Record<string, unknown>) => ({
  ...v2ThreadShell,
  id: THREAD,
  projectId: PROJECT,
  providerInstanceId: PROVIDER,
  title: "Thread one",
  status: "running",
  tags: ["watched"],
  createdAt: DateTime.makeUnsafe("2026-11-20T09:00:00.000Z"),
  updatedAt: DateTime.makeUnsafe("2026-11-20T10:00:00.000Z"),
  activeRunId: RunId.make("run-1"),
  settledAt: DateTime.makeUnsafe("2026-11-20T10:00:00.000Z"),
  promptCacheExpiresAt: DateTime.makeUnsafe("2026-11-20T10:05:00.000Z"),
  ...fields,
});

/** A run's update in a stored event, its status and root node given. */
const runUpdated = (sequence: number, id: string, status: string) => ({
  sequence,
  event: {
    type: "run.updated",
    threadId: THREAD,
    payload: { id, status, userMessageId: `message-${id}`, rootNodeId: `root-${id}` },
  },
});

/**
 * The server's stored events: a lifecycle event, a run's update in each of upstream's ten statuses,
 * a failed run whose root's latest failure is a usage limit, each kind of runtime request pending
 * and one resolved, and a secret's card pending and saved; what is told of each is in the test.
 */
const STORED = [
  { sequence: 1, event: { type: "thread.created", threadId: THREAD } },
  { sequence: 2, event: { type: "thread.settled", threadId: THREAD } },
  ...[
    "preparing",
    "queued",
    "starting",
    "running",
    "waiting",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
    "rolled_back",
  ].map((status, index) => runUpdated(3 + index, `run-${status}`, status)),
  runUpdated(13, "run-limited", "failed"),
  ...(
    [
      ["command", "pending"],
      ["file-read", "pending"],
      ["file-change", "pending"],
      ["permission", "pending"],
      ["user_input", "pending"],
      ["mcp-elicitation", "pending"],
      ["dynamic_tool_call", "pending"],
      ["auth_refresh", "pending"],
      ["command", "resolved"],
    ] as const
  ).map(([kind, status], index) => ({
    sequence: 14 + index,
    event: {
      type: "runtime-request.updated",
      threadId: THREAD,
      payload: { id: `request-${index}`, kind, status },
    },
  })),
  ...["pending", "saved"].map((secretStatus, index) => ({
    sequence: 23 + index,
    event: {
      type: "turn-item.updated",
      threadId: THREAD,
      payload: { id: `secret-${index}`, type: "secret_request", secretStatus },
    },
  })),
];

/** The failures at the root of `run-limited`, the latest a usage limit, and of `run-failed`, the latest a plain one after a usage limit. */
const failureItem = (runId: string, ordinal: number, failureClass: string) => ({
  id: `error-${runId}-${ordinal}`,
  type: "error",
  status: "failed",
  runId,
  nodeId: `root-${runId}`,
  ordinal,
  updatedAt: DateTime.makeUnsafe(`2026-11-20T10:00:0${ordinal}.000Z`),
  failure: { class: failureClass, message: "stopped", code: null, retryable: null },
});
const FAILURES = [
  failureItem("run-limited", 1, "provider_error"),
  failureItem("run-limited", 2, "usage_limit"),
  failureItem("run-failed", 1, "usage_limit"),
  failureItem("run-failed", 2, "provider_error"),
];

/** One live thread in a project rooted at `/work/project`, its run on. */
const layerThreads = Layer.mergeAll(
  Layer.succeed(ThreadManagementService, {
    // The thread, and each the fake launch service launched.
    getThreadShell: (threadId: ThreadId) =>
      Effect.sync(() => {
        if (threadId === THREAD) return shellOf({});
        const launched = recorded.launches.find((each) => each.threadId === threadId);
        return launched === undefined
          ? null
          : shellOf({
              id: threadId,
              projectId: launched.projectId,
              modelSelection: launched.modelSelection,
              deletedAt: null,
            });
      }),
    // The thread, and a subagent of it and a delegated child, which no list shows.
    getShellSnapshot: (options: { readonly projectId?: string }) =>
      Effect.succeed({
        threads:
          options.projectId === undefined || options.projectId === PROJECT
            ? [
                shellOf({}),
                shellOf({
                  id: "thread-2",
                  tags: [],
                  updatedAt: DateTime.makeUnsafe("2026-11-20T11:00:00.000Z"),
                }),
                shellOf({
                  id: "subagent-1",
                  lineage: { ...v2ThreadShell.lineage, relationshipToParent: "subagent" },
                }),
                shellOf({ id: "child-1", delegatedFrom: { threadId: "thread-2" } }),
              ]
            : [],
        archivedThreads: [],
      }),
    getThreadRecords: (
      _threadId: ThreadId,
      fields: ReadonlyArray<string>,
      filter: { readonly turnItemRunId?: string; readonly recentMessageLimit?: number },
    ) =>
      Effect.succeed(
        fields.includes("messages")
          ? {
              // The store's newest, oldest first.
              messages: [1, 2, 3]
                .map((n) => ({
                  id: `m${n}`,
                  role: n === 2 ? "assistant" : "user",
                  text: `text ${n}`,
                  createdAt: DateTime.makeUnsafe(`2026-11-20T10:0${n}:00.000Z`),
                }))
                .slice(-(filter.recentMessageLimit ?? 3)),
            }
          : { turnItems: FAILURES.filter((item) => item.runId === filter.turnItemRunId) },
      ),
    dispatch: (command: Record<string, unknown>) =>
      Effect.sync(() => {
        recorded.commands.push(command);
        return { sequence: 1, storedEvents: [] };
      }),
    closeThread: ({ action, ...input }: Record<string, unknown>) =>
      Effect.sync(() => {
        recorded.commands.push({ type: action, ...input });
        return { sequence: 1 };
      }),
    interruptThread: (input: Record<string, unknown>) =>
      Effect.sync(() => {
        recorded.commands.push({ type: "interrupt", ...input });
        return {};
      }),
    hasReceipt: (commandId: string) =>
      Effect.sync(() => recorded.sent.some((each) => each.commandId === commandId)),
    sendToThread: (input: Record<string, unknown>) =>
      Effect.sync(() => {
        recorded.sent.push(input);
        return { message: { attachments: input.attachments } };
      }),
    // A thread created, then one of each event an extension is told of, a run's start not among them.
    streamDomainEvents: Stream.fromIterable([
      ...[
        "thread.created",
        "thread.settled",
        "thread.unsettled",
        "thread.archived",
        "thread.deleted",
      ].map((type) => ({ type, threadId: THREAD })),
      ...["running", "completed"].map((status) => ({
        type: "run.updated",
        threadId: THREAD,
        payload: { status, userMessageId: "message-1" },
      })),
    ]),
  } as unknown as ThreadManagementService["Service"]),
  Layer.succeed(ProjectService, {
    getShell: (projectId: ProjectId) =>
      Effect.succeed(
        projectId === PROJECT ? Option.some({ workspaceRoot: "/work/project" }) : Option.none(),
      ),
    listShells: () => Effect.sync(() => recorded.projects),
    create: (input: { projectId: string; workspaceRoot: string }) =>
      Effect.sync(() => {
        const project = {
          id: input.projectId,
          workspaceRoot: input.workspaceRoot,
          archivedAt: null,
        };
        recorded.projects.push(project);
        return project;
      }),
    getByWorkspaceRoot: (workspaceRoot: string) =>
      Effect.sync(() =>
        Option.fromUndefinedOr(
          recorded.projects.find((each) => each.workspaceRoot === workspaceRoot),
        ),
      ),
    // Upstream's find-or-create by folder; the real one also reads a trailing slash as the same folder.
    bootstrap: (input: { projectId: string; workspaceRoot: string }) =>
      Effect.sync(() => {
        const found = recorded.projects.find((each) => each.workspaceRoot === input.workspaceRoot);
        if (found !== undefined) return { project: found, created: false };
        const project = {
          id: input.projectId,
          workspaceRoot: input.workspaceRoot,
          archivedAt: null,
        };
        recorded.projects.push(project);
        return { project, created: true };
      }),
  } as unknown as ProjectService["Service"]),
  // A launch accepted once per command; a second is its replay, refused in another project.
  Layer.succeed(ThreadLaunchService, {
    launch: (input: Record<string, unknown>) =>
      Effect.suspend(() => {
        const first = recorded.launches.find((each) => each.commandId === input.commandId);
        if (first !== undefined && first.projectId !== input.projectId)
          return Effect.die(new Error("Project identity changed."));
        recorded.launches.push(input);
        return Effect.succeed({ threadId: input.threadId, resumed: first !== undefined });
      }),
  } as unknown as ThreadLaunchService["Service"]),
  Layer.succeed(EventSinkV2, {
    latestSequence: () => Effect.succeed(STORED.length),
    stream: (input: { readonly afterSequence: number }) =>
      Stream.fromIterable(STORED.filter((stored) => stored.sequence > input.afterSequence)),
  } as unknown as EventSinkV2["Service"]),
  // Upstream has pruned its first event.
  Layer.succeed(OrchestrationEventStore, {
    prunedThroughSequence: Effect.succeed(1),
  } as unknown as OrchestrationEventStore["Service"]),
  // One provider able to run, with a five-hour window, and one switched off.
  Layer.succeed(ProviderRegistry, {
    getProviders: Effect.succeed([
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [{ slug: "gpt-6", name: "GPT-6" }],
        usageLimits: {
          checkedAt: "2026-11-20T10:00:00.000Z",
          windows: [
            {
              id: "five-hour",
              kind: "session",
              label: "5 hours",
              usedPercent: 40,
              resetsAt: "2026-11-20T12:00:00.000Z",
              windowDurationMins: 300,
            },
          ],
        },
      },
      {
        instanceId: "claude",
        driver: "claudeAgent",
        enabled: false,
        installed: true,
        status: "ready",
        models: [{ slug: "fable", name: "Fable" }],
      },
    ]),
    refresh: () =>
      Effect.sync(() => {
        recorded.refreshes += 1;
      }),
  } as unknown as ProviderRegistry["Service"]),
  Layer.succeed(UsageLimitSources, {
    current: Effect.succeed([]),
    refresh: Effect.sync(() => {
      recorded.refreshes += 1;
    }),
  } as unknown as UsageLimitSources["Service"]),
  Layer.succeed(ServerEnvironment, {
    getDescriptor: Effect.succeed({ environmentId: "env-1", label: "This Mac" }),
  } as unknown as ServerEnvironment["Service"]),
);

const layerBase = Layer.mergeAll(
  layerInProcessMcpServer,
  ExtensionUi.layer,
  layerThreads,
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-plugin-loader-test-" }),
  NodeCrypto.layer,
).pipe(Layer.provideMerge(NodeServices.layer));

/** The thread as an extension is given it. */
const THREAD_DATA = {
  id: THREAD,
  projectId: PROJECT,
  worktreePath: null,
  settledAt: "2026-11-20T10:00:00.000Z",
  archivedAt: null,
  deletedAt: null,
  title: "Thread one",
  tags: ["watched"],
  status: "running",
  createdAt: "2026-11-20T09:00:00.000Z",
  updatedAt: "2026-11-20T10:00:00.000Z",
  promptCacheExpiresAt: "2026-11-20T10:05:00.000Z",
};

const scopeOf = (thread: ThreadId | undefined): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-1"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "session-1",
  thread:
    thread === undefined
      ? undefined
      : { threadId: thread, providerSessionId: "session-1", providerInstanceId: PROVIDER },
  client:
    thread === undefined
      ? { sessionId: "client-1", label: "Client", access: "full-access" }
      : undefined,
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "loader-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "loader-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/**
 * An extension registering `<name>_whoami`, which answers with its caller, and recording its
 * import, activation and disposal; `activate` replaces its activation's body.
 */
const extensionSource = (name: string, options: { readonly activate?: string } = {}) => `
import { ActionRefused, Effect, HostCallError, Schema, SendRefused, Stream, Tool, Toolkit } from ${JSON.stringify(HOST_IMPORT)};
const events = globalThis.__pluginLoaderTestEvents;
events.push("import ${name}");
const Whoami = Tool.make("${name}_whoami", {
  description: "Who calls.",
  parameters: Schema.Struct({ greeting: Schema.String }),
  success: Schema.Struct({ greeting: Schema.String, caller: Schema.Unknown, dataDir: Schema.String }),
  failureMode: "return",
});
export const activate = (host) => Effect.gen(function* () {
  ${
    options.activate ??
    `yield* host.tools.register(Toolkit.make(Whoami), {
    ${name}_whoami: {
      access: "acts-as-caller",
      handle: ({ greeting }, caller) => Effect.succeed({ greeting, caller, dataDir: host.dataDir }),
    },
  });`
  }
  events.push("activate ${name}");
  yield* Effect.addFinalizer(() => Effect.sync(() => { events.push("dispose ${name}"); }));
});
`;

const manifestOf = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({ version: "0.3.0", contract: 2, effect: effectPackage.version, ...fields });

const pluginsDir = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return path.join(config.baseDir, "plugins");
});

/** Writes `<home>/plugins/<name>/` with each file given. */
const writeInstalled = (name: string, files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const [file, text] of Object.entries(files)) {
      const target = path.join(yield* pluginsDir, name, file);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, text);
    }
  });

const writeExtension = (name: string, options: { readonly activate?: string } = {}) =>
  writeInstalled(name, {
    "extension.json": manifestOf(),
    "main.mjs": extensionSource(name, options),
  });

/** Builds the loader, which loads everything at startup, and keeps it alive for the test's scope. */
const startLoaderWith = (bundled: PluginLoader.BundledPlugins) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(PluginLoader.layer(bundled));
    return Context.get(context, PluginLoader.PluginLoader);
  });

const listed = (loader: PluginLoader.PluginLoader["Service"]) =>
  Effect.map(loader.list, (plugins) =>
    plugins.map(({ name, version, kind, status }) => ({ name, version, kind, status })),
  );

/** A bundled plugin serving its name, or failing its activation with `failure`. */
const bundledPlugin =
  (name: string, failure?: string): PluginLoader.BundledPlugins[string] =>
  () =>
    Promise.resolve({
      activate: (host: PluginLoader.PluginHost) =>
        Effect.gen(function* () {
          events().push(`activate ${name}`);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              events().push(`dispose ${name}`);
            }),
          );
          if (failure !== undefined) return yield* Effect.fail(failure);
          yield* host.serve((_request, path) =>
            Effect.succeed(HttpServerResponse.text(`${host.name} ${path}`)),
          );
        }),
    });

/** What the plugin's published route answers for `path`. */
const answerOf = (loader: PluginLoader.PluginLoader["Service"], name: string, path: string) =>
  Effect.gen(function* () {
    const handler = loader.route(name);
    if (handler === undefined) return undefined;
    const request = HttpServerRequest.fromWeb(
      new Request(`http://127.0.0.1/api/plugins/${name}${path}`),
    );
    const response = yield* handler(request, path, [AuthOrchestrationReadScope]);
    return yield* Effect.promise(() => HttpServerResponse.toWeb(response).text());
  });

const callTool = (name: string, thread: ThreadId | undefined, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const result = yield* mcp
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scopeOf(thread)),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
    const text = result.content[0];
    return {
      isError: result.isError === true,
      body: text?.type === "text" ? JSON.parse(text.text) : undefined,
    };
  });

/** Whether the tool's visibility offers it to a call from `thread`, or from an outside client. */
const offered = (name: string, thread: ThreadId | undefined) =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const entry = mcp.tools.find((each) => each.tool.name === name);
    const enabledWhen = entry && Context.getOrUndefined(entry.annotations, McpSchema.EnabledWhen);
    if (enabledWhen === undefined) return entry !== undefined;
    return yield* Effect.sync(() =>
      enabledWhen({
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: mcpClient.clientInfo,
      }),
    ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scopeOf(thread)));
  });

it.effect(
  "startup loads an extension and lists its version; a thread's call reaches its handler with the caller's data, and an outside client is neither offered the tool nor answered",
  () =>
    Effect.gen(function* () {
      events().length = 0;
      yield* writeExtension("alpha");
      const loader = yield* startLoaderWith({});

      expect(yield* listed(loader)).toEqual([
        { name: "alpha", version: "0.3.0", kind: "installed", status: "loaded" },
      ]);
      expect(events()).toEqual(["import alpha", "activate alpha"]);
      expect(loader.route("alpha")).toBeUndefined();

      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const dataDir = `${config.stateDir}/plugins/alpha`;
      expect(yield* fs.exists(dataDir)).toBe(true);
      expect(yield* callTool("alpha_whoami", THREAD, { greeting: "hi" })).toEqual({
        isError: false,
        body: {
          greeting: "hi",
          dataDir,
          caller: {
            thread: THREAD_DATA,
            folder: "/work/project",
            fenced: false,
          },
        },
      });
      expect(yield* offered("alpha_whoami", THREAD)).toBe(true);
      expect(yield* offered("alpha_whoami", undefined)).toBe(false);
      // Hidden, the tool is not there for an outside client to call.
      const outside = yield* Effect.flip(callTool("alpha_whoami", undefined, { greeting: "hi" }));
      expect(outside.message).toBe("Tool 'alpha_whoami' not found");
    }).pipe(Effect.scoped, Effect.provide(layerBase)),
);

it.effect(
  "an extension this server does not serve is refused by name before any of its code runs",
  () =>
    Effect.gen(function* () {
      events().length = 0;
      const [major, minor] = effectPackage.version.split(".").map(Number);
      const source = (name: string) => ({ "main.mjs": extensionSource(name) });
      yield* writeInstalled("contract", {
        ...source("contract"),
        "extension.json": manifestOf({ contract: 3 }),
      });
      yield* writeInstalled("major", {
        ...source("major"),
        "extension.json": manifestOf({ effect: `${major! + 1}.0.0` }),
      });
      yield* writeInstalled("newer", {
        ...source("newer"),
        "extension.json": manifestOf({ effect: `${major}.${minor! + 1}.0` }),
      });
      yield* writeInstalled("loose", {
        ...source("loose"),
        "extension.json": manifestOf({ effect: `${major}.${minor}` }),
      });
      yield* writeInstalled("garbled", {
        ...source("garbled"),
        "extension.json": JSON.stringify({ version: 3, contract: 1 }),
      });
      yield* writeInstalled("bare", source("bare"));
      yield* writeInstalled("raw", { "builds/b1/main.mjs": extensionSource("raw") });
      const loader = yield* startLoaderWith({});

      const plugins = yield* loader.list;
      expect(plugins.map(({ name, status }) => ({ name, status }))).toEqual(
        ["bare", "contract", "garbled", "loose", "major", "newer", "raw"].map((name) => ({
          name,
          status: "refused",
        })),
      );
      const errorOf = (name: string) => plugins.find((each) => each.name === name)?.error;
      expect(errorOf("bare")).toContain("it has no extension.json");
      expect(errorOf("contract")).toContain("built against contract 3");
      expect(errorOf("garbled")).toContain("does not decode");
      expect(errorOf("loose")).toContain("is not a version x.y.z");
      expect(errorOf("major")).toContain("another major");
      expect(errorOf("newer")).toContain("newer than this server's");
      expect(errorOf("raw")).toContain("retired form");
      // A manifest that decoded lists its version though the extension is refused.
      expect(plugins.find((each) => each.name === "contract")?.version).toBe("0.3.0");
      expect(plugins.find((each) => each.name === "bare")?.version).toBeUndefined();
      expect(events()).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layerBase)),
);

it.effect(
  "an extension whose activation fails is closed and listed as failed, and the rest load",
  () =>
    Effect.gen(function* () {
      events().length = 0;
      // A finalizer dying as the failed activation closes leaves the activation's failure reported.
      yield* writeExtension("alpha", {
        activate: `yield* Effect.addFinalizer(() => Effect.sync(() => { events.push("dispose alpha"); }).pipe(Effect.andThen(Effect.die("cleanup broke"))));
  return yield* Effect.fail(new Error("boom"));`,
      });
      // A tool not named `<name>_*` fails the registration.
      yield* writeExtension("beta", {
        activate: `yield* host.tools.register(Toolkit.make(Tool.make("gamma_whoami", {})), {
    gamma_whoami: { access: "reads-as-caller", handle: () => Effect.void },
  });`,
      });
      yield* writeExtension("gamma");
      // Nor one the server already has: `delta` loads first and holds `delta_x_lookup`.
      const lookup = `yield* host.tools.register(Toolkit.make(Tool.make("delta_x_lookup", {})), {
    delta_x_lookup: { access: "reads-as-caller", handle: () => Effect.void },
  });`;
      yield* writeExtension("delta", { activate: lookup });
      yield* writeExtension("delta_x", { activate: lookup });
      const loader = yield* startLoaderWith({});

      const plugins = yield* loader.list;
      expect(plugins.map(({ name, status }) => ({ name, status }))).toEqual([
        { name: "alpha", status: "failed" },
        { name: "beta", status: "failed" },
        { name: "delta", status: "loaded" },
        { name: "delta_x", status: "failed" },
        { name: "gamma", status: "loaded" },
      ]);
      expect(plugins[0]?.error).toContain("boom");
      expect(plugins[1]?.error).toContain('"gamma_whoami", which is not named beta_*');
      expect(plugins[3]?.error).toContain('"delta_x_lookup", which the server already has');
      expect(events()).toEqual([
        "import alpha",
        "dispose alpha",
        "import beta",
        "import delta",
        "activate delta",
        "import delta_x",
        "import gamma",
        "activate gamma",
      ]);
      expect(yield* offered("gamma_whoami", THREAD)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layerBase)),
);

it.effect(
  "a bundled plugin activates at startup, lists the server's version, and shadows its installed folder",
  () =>
    Effect.gen(function* () {
      events().length = 0;
      yield* writeExtension("gamma");
      const loader = yield* startLoaderWith({ gamma: bundledPlugin("gamma") });

      expect(yield* listed(loader)).toEqual([
        { name: "gamma", version: packageJson.version, kind: "bundled", status: "loaded" },
      ]);
      expect(events()).toEqual(["activate gamma"]);
      expect(yield* answerOf(loader, "gamma", "/ping")).toBe("gamma /ping");
    }).pipe(Effect.scoped, Effect.provide(layerBase)),
);

it.effect("a bundled plugin that fails to activate is listed as failed and the rest load", () =>
  Effect.gen(function* () {
    events().length = 0;
    yield* writeExtension("alpha");
    const loader = yield* startLoaderWith({ gamma: bundledPlugin("gamma", "boom") });

    const plugins = yield* loader.list;
    expect(plugins.map(({ name, kind, status }) => ({ name, kind, status }))).toEqual([
      { name: "alpha", kind: "installed", status: "loaded" },
      { name: "gamma", kind: "bundled", status: "failed" },
    ]);
    expect(plugins[1]?.error).toContain("boom");
    expect(events()).toEqual(["activate gamma", "dispose gamma", "import alpha", "activate alpha"]);
    expect(loader.route("gamma")).toBeUndefined();
  }).pipe(Effect.scoped, Effect.provide(layerBase)),
);

/** An extension calling the threads and projects of the contract, its answers recorded as events. */
const THREADS_ACTIVATE = `
  const note = (label, effect) =>
    Effect.matchEffect(effect, {
      onFailure: (error) => Effect.sync(() => events.push(\`\${label} \${error._tag} \${error.call}: \${error.message}\`)),
      onSuccess: (value) => Effect.sync(() => events.push(\`\${label} \${JSON.stringify(value)}\`)),
    });
  yield* note("get", host.threads.get("thread-1"));
  yield* note("get unknown", host.threads.get("nobody"));
  const message = {
    threadId: "thread-1",
    key: "hello",
    header: { line: "[From the extension]", caption: null },
    text: "Hi",
  };
  yield* note("send", host.threads.send(message));
  yield* note("send again", host.threads.send(message));
  yield* note("send empty key", host.threads.send({ ...message, key: "" }));
  yield* note("send broken line", host.threads.send({ ...message, key: "x", header: { line: "a\\nb", caption: null } }));
  yield* note("send no line", host.threads.send({ ...message, key: "bare", header: { caption: null } }));
  yield* note("send unknown", host.threads.send({ ...message, threadId: "nobody" }));
  yield* note("send composed", host.threads.send({
    threadId: "thread-1",
    key: "reply",
    header: { line: "[A reply]", caption: null },
    composed: {
      text: "Yes",
      attachments: [{ type: "image", id: "attachment-1", name: "a.png", mimeType: "image/png", sizeBytes: 3 }],
      model: { instanceId: "codex", model: "picked" },
      runtimeMode: null,
      interactionMode: null,
    },
  }));
  yield* note("events", Effect.map(Stream.runCollect(Stream.take(host.threadEvents, 5)), (events) => Array.from(events)));
  yield* note("create", Effect.map(host.projects.create({ title: "Asks", workspaceRoot: "/work/asks" }), (project) => project.workspaceRoot));
  yield* note("list", Effect.map(host.projects.list(), (projects) => projects.map((project) => project.workspaceRoot)));
`;

it.effect(
  "an extension reads a thread, sends its own message once per key under a header naming it and the user's with its attachments, follows threads' events, and creates and lists projects; an empty key, a header line that breaks and an unknown thread fail the call",
  () =>
    Effect.gen(function* () {
      events().length = 0;
      recorded.sent.length = 0;
      recorded.projects.length = 0;
      yield* writeExtension("alpha", { activate: THREADS_ACTIVATE });
      yield* startLoaderWith({});
      expect(events().slice(1, -1)).toEqual([
        `get ${JSON.stringify(THREAD_DATA)}`,
        "get unknown null",
        "send undefined",
        "send again undefined",
        "send empty key HostCallError threads.send: the key is empty",
        expect.stringMatching(
          /^send broken line HostCallError threads\.send: the header does not decode/,
        ),
        "send no line undefined",
        'send unknown HostCallError threads.send: there is no thread "nobody"',
        "send composed undefined",
        `events ${JSON.stringify([...["settled", "unsettled", "archived", "deleted"].map((_tag) => ({ _tag, threadId: THREAD })), { _tag: "run-completed", threadId: THREAD, messageId: "message-1" }])}`,
        'create "/work/asks"',
        'list ["/work/asks"]',
      ]);
      expect(recorded.sent).toHaveLength(3);
      // The user's message, its attachment and picked model carried, the header added to its context.
      expect(recorded.sent[2]).toMatchObject({
        commandId: "alpha:reply",
        text: "Yes",
        attachments: [{ id: "attachment-1" }],
        modelSelection: { model: "picked" },
        createdBy: "user",
        creationSource: "web",
      });
      expect(messageHeaderOf(recorded.sent[2]?.context as never)?.line).toBe("[A reply]");
      expect(recorded.sent[0]).toMatchObject({
        threadId: THREAD,
        commandId: "alpha:hello",
        messageId: "alpha:hello",
        text: "Hi",
        mode: "queue",
        createdBy: "agent",
        creationSource: "server",
      });
      expect(messageHeaderOf(recorded.sent[0]?.context as never)).toEqual({
        extension: "alpha",
        line: "[From the extension]",
        caption: null,
      });
      // A header with no line: the agent reads the text as sent.
      expect(messageHeaderOf(recorded.sent[1]?.context as never)).toEqual({
        extension: "alpha",
        caption: null,
      });
    }).pipe(Effect.scoped, Effect.provide(layerBase)),
);

/** An extension calling the contract's launch, its other thread calls, models and limits, its answers recorded as events. */
const ORCHESTRATION_ACTIVATE = `
  const note = (label, effect) =>
    Effect.matchEffect(effect, {
      onFailure: (error) => Effect.sync(() => events.push(\`\${label} \${error._tag} \${error.call}: \${error.message}\`)),
      onSuccess: (value) => Effect.sync(() => events.push(\`\${label} \${JSON.stringify(value)}\`)),
    });
  const launch = {
    key: "build:task-1",
    path: "/work/builds",
    title: "Build task 1",
    message: "Build it",
    modelSelection: { instanceId: "codex", model: "gpt-6" },
    runtimeMode: "full-access",
    interactionMode: "default",
    tags: ["omega"],
    header: { line: "[From the Star omega]", caption: null },
  };
  yield* note("launch", host.threads.launch(launch));
  yield* note("launch again", host.threads.launch(launch));
  yield* note("launch again elsewhere", host.threads.launch({ ...launch, path: "/work/other" }));
  yield* note("launch unknown provider", host.threads.launch({ ...launch, key: "p", modelSelection: { instanceId: "claude", model: "fable" } }));
  yield* note("launch unknown model", host.threads.launch({ ...launch, key: "m", modelSelection: { instanceId: "codex", model: "gpt-0" } }));
  yield* note("launch two-line title", host.threads.launch({ ...launch, key: "l", title: "a\\nb" }));
  yield* note("launch blank message", host.threads.launch({ ...launch, key: "b", message: "  " }));
  yield* note("launch idle", host.threads.launch({ ...launch, key: "idle", message: undefined, tags: undefined, header: undefined }));
  yield* note("launch empty key", host.threads.launch({ ...launch, key: "" }));
  yield* note("launch relative", host.threads.launch({ ...launch, key: "r", path: "work" }));
  yield* note("launch broken tag", host.threads.launch({ ...launch, key: "t", tags: ["a\\nb"] }));
  yield* note("list", Effect.map(host.threads.list(), (threads) => threads.map((thread) => thread.id)));
  yield* note("list tagged", Effect.map(host.threads.list({ projectId: "project-1", tag: "watched" }), (threads) => threads.map((thread) => thread.id)));
  yield* note("list elsewhere", host.threads.list({ projectId: "project-2" }));
  yield* note("read", Effect.map(host.threads.read({ threadId: "thread-1", limit: 2 }), (messages) => messages.map((message) => [message.id, message.role, message.text, message.createdAt])));
  yield* note("read none", host.threads.read({ threadId: "thread-1", limit: 0 }));
  yield* note("rename", host.threads.update({ threadId: "thread-1", title: "Renamed" }));
  yield* note("rename two lines", host.threads.update({ threadId: "thread-1", title: "a\\nb" }));
  yield* note("tag", host.threads.update({ threadId: "thread-1", tag: "done", tagged: true }));
  yield* note("broken tag", host.threads.update({ threadId: "thread-1", tag: "", tagged: true }));
  yield* note("settle", host.threads.settle("thread-1"));
  yield* note("archive", host.threads.archive("thread-1"));
  yield* note("interrupt", host.threads.interrupt("thread-1"));
  yield* note("settle unknown", host.threads.settle("nobody"));
  yield* note("read unknown", host.threads.read({ threadId: "nobody", limit: 1 }));
  yield* note("models", host.models.list());
  yield* note("limits", host.limits.get());
  yield* note("refresh", host.limits.refresh());
`;

it.effect(
  "an extension launches a thread once per key at a folder through the project rooted there, finds, reads, renames, tags, settles, archives and interrupts threads, and reads the server's models and limits; a call that names nothing it can act on fails",
  () =>
    Effect.gen(function* () {
      events().length = 0;
      recorded.projects.length = 0;
      recorded.launches.length = 0;
      recorded.commands.length = 0;
      recorded.refreshes = 0;
      yield* writeExtension("alpha", { activate: ORCHESTRATION_ACTIVATE });
      yield* startLoaderWith({});

      const launched = recorded.launches[0]!;
      const threadId = launched.threadId as string;
      expect(threadId).toMatch(/^alpha:launch:[0-9a-f]{64}$/);
      const idle = recorded.launches[2]!.threadId as string;
      expect(events().slice(1, -1)).toEqual([
        `launch ${JSON.stringify({ threadId, resumed: false })}`,
        `launch again ${JSON.stringify({ threadId, resumed: true })}`,
        `launch again elsewhere HostCallError threads.launch: the key "build:task-1" launched thread "${threadId}" in another folder; a retry names the same path`,
        'launch unknown provider HostCallError threads.launch: no enabled provider "claude" runs here (models.list)',
        expect.stringMatching(/^launch unknown model HostCallError threads\.launch: .*gpt-0/),
        "launch two-line title HostCallError threads.launch: the title is not one line of text",
        "launch blank message HostCallError threads.launch: the message is empty; leave it out to launch the thread idle",
        `launch idle ${JSON.stringify({ threadId: idle, resumed: false })}`,
        "launch empty key HostCallError threads.launch: the key is empty",
        'launch relative HostCallError threads.launch: the path "work" is not absolute',
        expect.stringMatching(
          /^launch broken tag HostCallError threads\.launch: a tag does not decode/,
        ),
        'list ["thread-2","thread-1"]',
        'list tagged ["thread-1"]',
        "list elsewhere []",
        `read ${JSON.stringify([
          ["m2", "assistant", "text 2", "2026-11-20T10:02:00.000Z"],
          ["m3", "user", "text 3", "2026-11-20T10:03:00.000Z"],
        ])}`,
        "read none HostCallError threads.read: the limit 0 is no positive integer",
        "rename undefined",
        "rename two lines HostCallError threads.update: the title is not one line of text",
        "tag undefined",
        expect.stringMatching(/^broken tag HostCallError threads\.update: /),
        "settle undefined",
        "archive undefined",
        "interrupt undefined",
        'settle unknown HostCallError threads.settle: there is no thread "nobody"',
        'read unknown HostCallError threads.read: there is no thread "nobody"',
        `models ${JSON.stringify([{ instanceId: "codex", driver: "codex", displayName: "Codex", models: [{ id: "gpt-6", name: "GPT-6" }] }])}`,
        `limits ${JSON.stringify({
          accounts: [
            {
              provider: "codex",
              displayName: "Codex",
              email: null,
              plan: null,
              hub: null,
              checkedAt: "2026-11-20T10:00:00.000Z",
              windows: [
                {
                  id: "five-hour",
                  kind: "session",
                  label: "5 hours",
                  lengthMins: 300,
                  usedPercent: 40,
                  resetsAt: "2026-11-20T12:00:00.000Z",
                },
              ],
            },
          ],
          notices: [],
        })}`,
        "refresh undefined",
      ]);
      // One project for the folder, made by the first launch and found by the rest.
      expect(recorded.projects.map((project) => project.workspaceRoot)).toEqual(["/work/builds"]);
      expect(launched).toMatchObject({
        commandId: threadId,
        projectId: recorded.projects[0]!.id,
        title: "Build task 1",
        titleRenamed: true,
        modelSelection: { instanceId: "codex", model: "gpt-6" },
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: { messageId: threadId, text: "Build it", attachments: [] },
        tags: ["omega"],
        createdBy: "agent",
        creationSource: "server",
      });
      // The first message carries the header naming the extension, as a send's does.
      expect(messageHeaderOf((launched.initialMessage as { context: never }).context)).toEqual({
        extension: "alpha",
        line: "[From the Star omega]",
        caption: null,
      });
      // The retry replayed at the model the thread started with.
      expect(recorded.launches[1]).toMatchObject({
        commandId: threadId,
        projectId: launched.projectId,
      });
      expect(recorded.launches[2]).not.toHaveProperty("initialMessage");
      expect(recorded.launches[2]).not.toHaveProperty("tags");
      expect(recorded.commands.map(({ commandId: _commandId, ...command }) => command)).toEqual([
        { type: "thread.metadata.update", threadId: THREAD, title: "Renamed" },
        { type: "thread.tag.set", threadId: THREAD, tag: "done", tagged: true },
        { type: "settle", threadId: THREAD, byOwnAgent: false },
        { type: "thread.archive", threadId: THREAD },
        { type: "interrupt", projectId: PROJECT, threadId: THREAD },
      ]);
      expect(
        recorded.commands.every((command) => String(command.commandId).startsWith("alpha:")),
      ).toBe(true);
      expect(recorded.refreshes).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(layerBase)),
);

/** An extension following thread events from now, from the start and after an event, and with cursors none was told by. */
const EVENTS_ACTIVATE = `
  const note = (label, effect) =>
    Effect.matchEffect(effect, {
      onFailure: (error) => Effect.sync(() => events.push(\`\${label} \${JSON.stringify(error)}\`)),
      onSuccess: (value) => Effect.sync(() => events.push(\`\${label} \${JSON.stringify(value)}\`)),
    });
  const after = (cursor) => Effect.map(Stream.runCollect(host.threadEventsAfter(cursor)), (told) => Array.from(told));
  const head = yield* host.threadEventsHead();
  yield* note("head", Effect.succeed(head));
  yield* note("now", after(head));
  yield* note("start", after("1"));
  yield* note("after 9", Effect.map(after("9"), (told) => told.map((event) => event.id)));
  yield* note("pruned", after("0"));
  yield* note("garbled", after("9a"));
  yield* note("future", after("25"));
`;

it.effect(
  "an extension follows thread events after a cursor, from the head or an event's id: a run's end with its outcome mapped from upstream's statuses and usage-limit failures, and what a thread waits on the user for; a cursor behind what upstream pruned, garbled or past the head fails",
  () =>
    Effect.gen(function* () {
      events().length = 0;
      yield* writeExtension("alpha", { activate: EVENTS_ACTIVATE });
      yield* startLoaderWith({});

      const ended = (sequence: number, run: string, outcome: string) => ({
        id: String(sequence),
        _tag: "run-ended",
        threadId: THREAD,
        runId: run,
        messageId: `message-${run}`,
        outcome,
      });
      const waiting = (sequence: number, requestId: string, kind: string) => ({
        id: String(sequence),
        _tag: "waiting",
        threadId: THREAD,
        requestId,
        kind,
      });
      expect(events().slice(1, -1)).toEqual([
        'head "24"',
        "now []",
        `start ${JSON.stringify([
          { id: "2", _tag: "settled", threadId: THREAD },
          // Upstream's ten statuses: the five ways a run stops; going, and a rollback of runs that ended, are no end.
          ended(8, "run-completed", "completed"),
          ended(9, "run-interrupted", "interrupted"),
          // A failed run is limited when its root's latest failure is a usage limit.
          ended(10, "run-failed", "failed"),
          ended(11, "run-cancelled", "cancelled"),
          ended(13, "run-limited", "limited"),
          // Approvals and questions as upstream's milestones read them; a client's own requests and a resolved one are not told.
          waiting(14, "request-0", "approval"),
          waiting(15, "request-1", "approval"),
          waiting(16, "request-2", "approval"),
          waiting(17, "request-3", "approval"),
          waiting(18, "request-4", "question"),
          waiting(19, "request-5", "question"),
          waiting(23, "secret-0", "secret"),
        ])}`,
        `after 9 ${JSON.stringify(["10", "11", "13", "14", "15", "16", "17", "18", "19", "23"])}`,
        // Behind what upstream pruned, the stream refuses rather than skip.
        `pruned ${JSON.stringify({ _tag: "ThreadEventsPruned", cursor: "0", prunedThrough: "1" })}`,
        `garbled ${JSON.stringify({ _tag: "HostCallError", call: "threadEventsAfter", message: '"9a" is no thread event\'s id' })}`,
        `future ${JSON.stringify({ _tag: "HostCallError", call: "threadEventsAfter", message: '"25" is past the newest thread event, 24' })}`,
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerBase)),
);

/** An extension registering a toy RPC group, `name` its name, its one call adding one, and a second call `extra` if given. */
const rpcActivate = (name: string, extra?: string) => `
  const Add = Rpc.make("add", { payload: Schema.Struct({ n: Schema.Number }), success: Schema.Number });
  const calls = ${JSON.stringify(extra ?? null)} === null ? [Add] : [Add, Rpc.make(${JSON.stringify(extra)})];
  yield* host.rpc.register(${JSON.stringify(name)}, RpcGroup.make(...calls), {
    add: ({ n }) => Effect.succeed(n + 1),
  });
`;

it.effect(
  "an extension registers an RPC group under a name unique on the server, whose calls its handlers answer, for its activation; a taken or malformed name, or calls no watcher's API can hold, fail the registration",
  () =>
    Effect.gen(function* () {
      events().length = 0;
      yield* writeInstalled("alpha", {
        "extension.json": manifestOf(),
        "main.mjs": extensionSource("alpha", { activate: rpcActivate("toy") }).replace(
          "Tool, Toolkit }",
          "Tool, Toolkit, Rpc, RpcGroup }",
        ),
      });
      // A taken name, a name no identifier or a handler's own, calls no watcher's API can hold, and a call with no handler.
      for (const [extension, name, extra] of [
        ["beta", "toy", undefined],
        ["gamma", "Toy-group", undefined],
        ["delta", "clash", "add.more"],
        ["epsilon", "dashed", "add-more"],
        ["zeta", "proto", "__proto__.x"],
        ["eta", "state", undefined],
        ["theta", "unhandled", "sub"],
      ] as const)
        yield* writeInstalled(extension, {
          "extension.json": manifestOf(),
          "main.mjs": extensionSource(extension, { activate: rpcActivate(name, extra) }).replace(
            "Tool, Toolkit }",
            "Tool, Toolkit, Rpc, RpcGroup }",
          ),
        });
      const scope = yield* Scope.make();
      const built = yield* Layer.buildWithScope(PluginLoader.layer({}), scope);
      const loader = Context.get(built, PluginLoader.PluginLoader);
      const rpc = Context.get(built, ExtensionRpc.ExtensionRpc);

      const plugins = yield* loader.list;
      expect(plugins.map(({ name, status }) => ({ name, status }))).toEqual([
        { name: "alpha", status: "loaded" },
        { name: "beta", status: "failed" },
        { name: "delta", status: "failed" },
        { name: "epsilon", status: "failed" },
        { name: "eta", status: "failed" },
        { name: "gamma", status: "failed" },
        { name: "theta", status: "failed" },
        { name: "zeta", status: "failed" },
      ]);
      const errorOf = (name: string) => plugins.find((each) => each.name === name)?.error;
      expect(errorOf("beta")).toContain('the RPC group "toy", which "alpha" has');
      expect(errorOf("gamma")).toContain('the RPC group "Toy-group", not an identifier');
      expect(errorOf("delta")).toContain('the call "add" is also a namespace of calls');
      expect(errorOf("zeta")).toContain('the call "__proto__.x" is not a dotted path');
      expect(errorOf("eta")).toContain('the RPC group "state", not an identifier');
      expect(errorOf("theta")).toContain('the call "sub" has no handler');
      expect(errorOf("epsilon")).toContain(
        'the call "add-more" is not a dotted path of identifiers',
      );
      const groups = yield* rpc.groups;
      expect([...groups.keys()]).toEqual(["toy"]);
      const toy = groups.get("toy")!;
      expect(toy.extension).toBe("alpha");
      // Its handlers as registered, a call taking its payload, as a watcher's will.
      const add = toy.handlers["add"] as unknown as (input: { n: number }) => Effect.Effect<number>;
      expect(yield* add({ n: 41 })).toBe(42);

      yield* Scope.close(scope, Exit.void);
      expect((yield* rpc.groups).size).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layerBase)),
);

/** An extension publishing a shelf row whose actions move it, and one with a page of turns and a reply box, which its send handler answers. */
const UI_ACTIVATE = `
  const page = (reply, ...files) => ({
    ...row("settled"),
    key: "p",
    icon: "comment-unresolved",
    actions: [],
    open: {
      page: {
        turns: files.map((file, index) => ({
          file,
          author: index === 0 ? { thread: "thread-1" } : { user: true },
          at: "2026-12-01T12:00:00.000Z",
        })),
        reply: { project: "project-1", chips: [], then: reply },
        seen: "seen",
      },
    },
  });
  const row = (shelf) => ({
    key: "a",
    shelf,
    title: "Ship it?",
    poster: { thread: "thread-1" },
    status: { icon: "inbox", label: "Asked" },
    actions: [
      { id: "snooze", label: "Snooze", icon: "clock", input: { kind: "instant", label: "Snooze until" }, then: snoozed },
      { id: "settle", label: "Settle", icon: "check", text: true },
    ],
    open: {},
  });
  const drawn = (time) => ({ shelf: "snoozed", status: { icon: "bell-slash", label: "Snoozed", time } });
  const snoozed = drawn({ of: "input", as: "clock" });
  const replied = { shelf: "working", status: { icon: "comment", label: "Replied", time: { of: "click", as: "age" } } };
  const wake = { id: "wake", label: "Wake", icon: "bell" };
  const paged = page(replied, "/a/bundle.md", "/a/comments/1.md");
  yield* host.ui.publish("shelf-row", [row("inbox"), paged]);
  yield* host.ui.onAction(({ slot, key, action, value }) =>
    action === "settle"
      ? Effect.fail(new ActionRefused({ message: "not now" }))
      : action === "seen"
      ? Effect.sync(() => events.push(\`act \${slot} \${key} \${action} \${value}\`))
      : Effect.sync(() => events.push(\`act \${slot} \${key} \${action} \${value}\`)).pipe(
          Effect.andThen(host.ui.publish("shelf-row", [row("snoozed"), paged])),
          Effect.orDie,
        ),
  );
  yield* host.ui.onSend(({ key, last, message }) =>
    message.text === "no"
      ? Effect.fail(new SendRefused({ message: "not here" }))
      : Effect.sync(() => {
          events.push(\`send \${key} \${last} \${JSON.stringify(message)}\`);
        }),
  );
  const seenAsAction = page(replied, "/a/bundle.md");
  seenAsAction.actions = [wake];
  seenAsAction.open.page.seen = "wake";
  // A second handler, a repeated key, an undecodable item, an unknown slot and a \`then\` or a page the page cannot draw fail their calls.
  for (const call of [
    host.ui.onSend(() => Effect.void),
    host.ui.publish("shelf-row", [row("inbox"), row("inbox")]),
    host.ui.publish("shelf-row", [{ key: "x" }]),
    host.ui.publish("nowhere", []),
    host.ui.publish("shelf-row", [{ ...row("inbox"), actions: [{ ...wake, then: snoozed }] }]),
    host.ui.publish("shelf-row", [page(replied, "/a/bundle.md", "/a/bundle.md")]),
    host.ui.publish("shelf-row", [page(snoozed, "/a/bundle.md")]),
    host.ui.publish("shelf-row", [seenAsAction]),
  ]) {
    const error = yield* Effect.flip(call);
    events.push(\`\${error instanceof HostCallError} \${error.call}: \${error.message.split(":")[1].trim()}\`);
  }
`;

it.effect(
  "an extension's published items are state the page follows; an action and a reply box's send reach its handlers, each unknown name refused, and the items go with its activation",
  () =>
    Effect.gen(function* () {
      events().length = 0;
      yield* writeExtension("alpha", { activate: UI_ACTIVATE });
      const ui = yield* ExtensionUi.ExtensionUi;
      const scope = yield* Scope.make();
      yield* Layer.buildWithScope(PluginLoader.layer({}), scope);
      expect(events().slice(1, 9)).toEqual([
        "true ui.onSend: it has a handler already, one per activation",
        'true ui.publish: the key "a" repeats in "shelf-row"',
        'true ui.publish: an item of "shelf-row" does not decode',
        'true ui.publish: there is no slot "nowhere"',
        'true ui.publish: the action "wake" of "a" draws its input\'s time, and takes none',
        'true ui.publish: the page of "p" repeats a turn\'s file',
        'true ui.publish: the reply box of "p" draws an input\'s time, and a send has none',
        'true ui.publish: the page of "p" is seen as "wake", which is an action of its own',
      ]);

      // A subscriber gets the whole set, then each change: the action's own publish, then the list gone.
      const following = yield* ui.published.pipe(
        Stream.take(3),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      const until = "2026-11-27T09:00:00.000Z";
      yield* ui.act({
        extension: "alpha",
        slot: "shelf-row",
        key: "a",
        action: "snooze",
        value: until,
      });
      expect(events()).toContain(`act shelf-row a snooze ${until}`);
      const message = {
        text: "Ship it",
        attachments: [
          {
            type: "image" as const,
            id: "upload-1",
            name: "a.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
        model: null,
        runtimeMode: null,
        interactionMode: null,
      };
      // A reply box's send names the last turn its page showed, and is answered with nothing.
      const boxed = {
        extension: "alpha",
        slot: "shelf-row",
        key: "p",
        last: "/a/comments/1.md",
        message,
      };
      expect(yield* ui.send(boxed)).toEqual({});
      expect(events()).toContain(`send p /a/comments/1.md ${JSON.stringify(message)}`);
      // A page seen sends its row's \`seen\` with the last turn it showed, as an action.
      yield* ui.act({
        extension: "alpha",
        slot: "shelf-row",
        key: "p",
        action: "seen",
        value: "/a/comments/1.md",
      });
      expect(events()).toContain("act shelf-row p seen /a/comments/1.md");

      const refusal = <A>(effect: Effect.Effect<A, { readonly message: string }>) =>
        Effect.map(Effect.flip(effect), (error) => error.message);
      const act = (fields: Partial<Parameters<typeof ui.act>[0]>) =>
        refusal(
          ui.act({
            extension: "alpha",
            slot: "shelf-row",
            key: "a",
            action: "snooze",
            value: until,
            ...fields,
          }),
        );
      expect([
        yield* act({ extension: "beta" }),
        yield* act({ slot: "nowhere" }),
        yield* act({ key: "b" }),
        yield* act({ action: "wake" }),
        yield* act({ value: undefined }),
        yield* act({ value: "soon" }),
        yield* act({ action: "settle" }),
        yield* act({ action: "settle", value: undefined }),
        yield* act({ key: "p", action: "seen", value: "/a/elsewhere.md" }),
        yield* act({ key: "p", action: "seen", value: undefined }),
        yield* refusal(ui.send({ ...boxed, message: { ...message, text: "no" } })),
        yield* refusal(ui.send({ ...boxed, key: "a" })),
      ]).toEqual([
        'The extension "beta" has nothing in the slot "shelf-row".',
        'There is no slot "nowhere".',
        'The extension "alpha" has no item "b" in "shelf-row".',
        'The item "a" has no action "wake".',
        'The action "snooze" needs a value.',
        'The action "snooze" needs an ISO 8601 time.',
        'The action "settle" takes no value.',
        "not now",
        'The page of "p" is seen up to one of its turns\' files.',
        'The page of "p" is seen up to one of its turns\' files.',
        "not here",
        'The item "a" has no reply box.',
      ]);

      yield* Scope.close(scope, Exit.void);
      const lists = [...(yield* Fiber.join(following))];
      // What the action and the reply declare, and the page of turns, reach the page as published.
      const paged = lists[0]!.items[1] as ExtensionShelfRow;
      expect([paged.icon, paged.open.page]).toEqual([
        "comment-unresolved",
        {
          turns: [
            {
              file: "/a/bundle.md",
              author: { thread: "thread-1" },
              at: "2026-12-01T12:00:00.000Z",
            },
            { file: "/a/comments/1.md", author: { user: true }, at: "2026-12-01T12:00:00.000Z" },
          ],
          seen: "seen",
          reply: {
            project: "project-1",
            chips: [],
            then: {
              shelf: "working",
              status: { icon: "comment", label: "Replied", time: { of: "click", as: "age" } },
            },
          },
        },
      ]);
      const first = lists[0]!.items[0] as ExtensionShelfRow;
      expect(first.actions[0]?.then).toEqual({
        shelf: "snoozed",
        status: { icon: "bell-slash", label: "Snoozed", time: { of: "input", as: "clock" } },
      });
      const seen = lists.map(({ extension, slot, items }) => ({
        extension,
        slot,
        shelves: items.map((item) => (item as { shelf: string }).shelf),
      }));
      expect(seen).toEqual([
        { extension: "alpha", slot: "shelf-row", shelves: ["inbox", "settled"] },
        { extension: "alpha", slot: "shelf-row", shelves: ["snoozed", "settled"] },
        { extension: "alpha", slot: "shelf-row", shelves: [] },
      ]);
      // Gone with its activation: its handlers too.
      expect(yield* act({})).toBe('The extension "alpha" has nothing in the slot "shelf-row".');
    }).pipe(Effect.scoped, Effect.provide(layerBase)),
);

it("the extension entry exports the contract and the Effect namespaces, and nothing else", async () => {
  // Taking a name off, or adding one, is a change to what every extension may use.
  expect(Object.keys(await import("../extensionHost.ts")).toSorted()).toEqual([
    "ActionRefused",
    "CONTRACT",
    "DateTime",
    "Effect",
    "FileSystem",
    "HostCallError",
    "Manifest",
    "Path",
    "Project",
    "Rpc",
    "RpcGroup",
    "Schema",
    "Semaphore",
    "SendRefused",
    "Stream",
    "Thread",
    "ThreadEventsPruned",
    "Tool",
    "ToolAccess",
    "ToolCaller",
    "Toolkit",
  ]);
});
