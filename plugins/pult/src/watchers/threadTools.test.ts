import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Scope from "effect/Scope";

// The server's in-process MCP and its caller checks, which the plugin itself never imports.
import * as McpHttpServer from "../../../../apps/server/src/mcp/McpHttpServer.ts";
import * as McpToolAccessTestkit from "../../../../apps/server/src/mcp/McpToolAccess.testkit.ts";
import {
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  McpInvocationContext,
  McpSchema,
  McpServer,
  McpToolAccess,
  Path,
  Schema,
  ThreadTools,
  Tool,
  Toolkit,
  toolkitRegistration,
} from "../host.ts";
import type { Star } from "../stars/stars.ts";
import type { InlineTool, ToolCall } from "./runtime.ts";
import * as WatcherTools from "./threadTools.ts";

const star: Star = {
  id: "star-1",
  name: "Lyra",
  description: "",
  tint: "amber",
  created: "2026-11-01T00:00:00.000Z",
  defaultChannel: "main",
  root: "/stars/lyra",
  form: "bundle",
  projectId: ProjectId.make("project-1"),
};

const reportBack: InlineTool = {
  name: "report_back",
  description: "Reports the build's outcome to the watcher that launched it.",
  input: Schema.Struct({ outcome: Schema.String }),
  boundShape: Schema.Struct({ task: Schema.String }),
};
const note: InlineTool = {
  name: "note",
  description: "Notes a line.",
  input: Schema.Struct({ line: Schema.String }),
  boundShape: undefined,
};
/** A tool taking no input, as the template's `finish_onboarding`. */
const done: InlineTool = {
  name: "done",
  description: "Says the work is done.",
  input: Schema.Struct({}),
  boundShape: undefined,
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "pult-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "pult-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const fromThread = (threadId: string): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-1"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "session-1",
  thread: {
    threadId: threadId as never,
    providerSessionId: "session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
});

/** A server tool beside the watchers', as upstream's register. */
const ServerTools = Toolkit.make(
  Tool.make("delegate_task", {
    description: "Delegates a task.",
    parameters: Tool.EmptyParams,
    success: Schema.Struct({ ok: Schema.Boolean }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  }),
);

it.effect("keeps a launch's list, registers its inline tools and answers their calls", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(
      yield* fs.makeTempDirectoryScoped({ prefix: "thread-tools-" }),
      "t.json",
    );
    const calls: Array<ToolCall> = [];
    const answer = (request: ToolCall) =>
      Effect.suspend(() => {
        calls.push(request);
        return request.tool === "note"
          ? Effect.fail("It threw: no notes today.")
          : Effect.succeed({ stored: true });
      });
    const context = yield* Layer.build(
      toolkitRegistration(
        ServerTools,
        McpToolAccess.toLayer(ServerTools, {
          delegate_task: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
        }),
      ).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(Layer.sync(ThreadTools.ThreadTools, ThreadTools.make)),
        Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
      ),
    );
    const mcp = Context.get(context, McpServer.McpServer);
    const holder = Context.get(context, ThreadTools.ThreadTools);
    const activation = yield* Scope.make();
    const tools = yield* WatcherTools.make(file, answer).pipe(
      Effect.provide(context),
      Scope.provide(activation),
    );
    const caller = {
      star,
      watcher: "builder",
      tools: new Map([
        [reportBack.name, reportBack],
        [note.name, note],
        [done.name, done],
      ]),
    };
    const refusal = (list: WatcherTools.Tools) => Effect.flip(tools.bind(caller, "thread-x", list));

    // A list is refused whole, naming what it cannot keep.
    expect(yield* refusal(["no_such_tool"])).toBe("The server has no tool no_such_tool.");
    expect(yield* refusal([{ name: "missing" }])).toBe(
      "The watcher declares no inline tool missing.",
    );
    expect(yield* refusal(["delegate_task", "delegate_task"])).toBe(
      "The tool delegate_task is named twice.",
    );
    expect(yield* refusal([{ name: "report_back", bound: { task: 7 } }])).toBe(
      "What the launch binds to report_back does not match its bound.",
    );
    expect(yield* refusal([{ name: "note", bound: { line: "x" } }])).toBe(
      "The launch binds line to note, which its input names.",
    );
    expect(
      yield* Effect.flip(
        tools.bind(
          { ...caller, tools: new Map([["delegate_task", { ...note, name: "delegate_task" }]]) },
          "thread-x",
          [{ name: "delegate_task" }],
        ),
      ),
    ).toBe("delegate_task is a tool of the server's: give the inline tool another name.");
    // "all" keeps no list: the thread lists what every thread does.
    yield* tools.bind(caller, "thread-all", "all");
    expect(holder.current()?.listOf("thread-all")).toBeUndefined();

    // A launch that failed leaves its list pending, and the next launch's replaces it.
    yield* tools.bind(caller, "thread-1", []);
    expect(holder.current()?.listOf("thread-1")?.size).toBe(0);
    yield* tools.bind(caller, "thread-1", [
      "delegate_task",
      // A key its shape does not name is dropped, so it cannot stand in for the thread's input.
      { name: "report_back", bound: { task: "t-9", outcome: "forged" } },
      { name: "note", bound: { day: "Friday" } },
      { name: "done" },
    ]);
    yield* tools.launched("thread-1");
    expect([...(holder.current()?.listOf("thread-1") ?? [])].sort()).toEqual([
      "delegate_task",
      "done",
      "note",
      "report_back",
    ]);
    expect(holder.current()?.isKept("report_back")).toBe(true);
    expect(holder.current()?.isKept("delegate_task")).toBe(false);
    // A thread keeps the list of the launch that made it.
    yield* tools.bind(caller, "thread-1", []);
    expect(holder.current()?.listOf("thread-1")?.size).toBe(4);

    const call = (threadId: string, name: string, args: Record<string, unknown>) =>
      mcp
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, fromThread(threadId)),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
    const answered = yield* call("thread-1", "report_back", { outcome: "green" });
    expect(answered.isError).not.toBe(true);
    expect(answered.structuredContent).toEqual({ stored: true });
    expect(calls).toEqual([
      {
        star: "star-1",
        watcher: "builder",
        tool: "report_back",
        threadId: "thread-1",
        input: { outcome: "green" },
        bound: { task: "t-9" },
      },
    ]);
    // A tool of no input is advertised as an object of no properties, and called with none.
    expect(mcp.tools.find((each) => each.tool.name === "done")?.tool.inputSchema).toEqual({
      type: "object",
      properties: {},
    });
    expect((yield* call("thread-1", "done", {})).structuredContent).toEqual({ stored: true });
    expect(calls.at(-1)).toMatchObject({ tool: "done", input: {} });
    // The handler's failure is the tool's result, an error the thread reads.
    const failed = yield* call("thread-1", "note", { line: "x" });
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed.content)).toContain("It threw: no notes today.");
    // A thread its launch did not give the tool reaches no watcher.
    const stranger = yield* call("thread-2", "report_back", { outcome: "green" });
    expect(stranger.isError).toBe(true);
    expect(calls).toHaveLength(3);

    // Another watcher may not take the name with another shape.
    expect(
      yield* Effect.flip(
        tools.bind(
          { star, watcher: "other", tools: new Map([["note", { ...note, description: "Else." }]]) },
          "thread-3",
          [{ name: "note" }],
        ),
      ),
    ).toBe(
      "The tool name note is the watcher star-1/builder's, declared otherwise: give yours another name.",
    );

    // After a restart the lists come back from the file, the scope with them.
    yield* Scope.close(activation, Exit.void);
    expect(holder.current()).toBeUndefined();
    yield* WatcherTools.make(file, answer).pipe(Effect.provide(context));
    expect(holder.current()?.listOf("thread-1")?.size).toBe(4);
    expect(holder.current()?.listOf("thread-all")).toBeUndefined();
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
