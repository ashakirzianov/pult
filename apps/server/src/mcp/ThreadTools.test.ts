// Pult: the hook point on a thread's own list of tools (`ThreadTools.ts`).
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as ThreadTools from "./ThreadTools.ts";

const environmentId = EnvironmentId.make("environment-thread-tools-test");

const tool = (name: string, description: string) =>
  Tool.make(name, {
    description,
    parameters: Schema.Struct({ note: Schema.optional(Schema.String) }),
    success: Schema.Struct({ ok: Schema.Boolean }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  });

const Tools = Toolkit.make(
  tool("delegate_task", "Delegates a task."),
  tool("schedule_task", "Schedules a task."),
  tool("report_back", "Reports a result back to whoever launched the thread."),
);

it.effect("lists and calls only a thread's own tools, and what it did to every other thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scopeFor = (token: string): McpInvocationContext.McpThreadInvocationScope => ({
        environmentId,
        requestNamespace: token,
        thread: {
          threadId: ThreadId.make(`thread-${token}`),
          providerSessionId: token,
          providerInstanceId: ProviderInstanceId.make("copilot"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      });
      const tokens = ["listed", "listedDeferring", "plain", "plainDeferring"];
      const scopes = new Map(tokens.map((token) => [token, scopeFor(token)]));
      const reads = McpToolAccess.reads(() => Effect.succeed({ ok: true }));
      const holder = ThreadTools.make();
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(
            Tools,
            McpToolAccess.toLayer(Tools, {
              delegate_task: reads,
              schedule_task: reads,
              report_back: reads,
            }),
          ),
          McpHttpServer.layerToolSearch,
          ThreadTools.layerVisibility,
        ),
      ).pipe(
        Layer.provide(Layer.succeed(ThreadTools.ThreadTools, holder)),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-thread-tools-test-" })),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(scopes.get(token)),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const session = (token: string, exposure?: "deferred") =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...(exposure === undefined ? {} : { "t3-tool-exposure": exposure }),
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const rpc = (method: string, params: object) =>
            httpClient
              .post("/mcp", {
                headers: {
                  ...headers,
                  "mcp-session-id": initialize.headers["mcp-session-id"]!,
                  "mcp-protocol-version": "2025-06-18",
                },
                body: HttpBody.text(
                  JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                  "application/json",
                ),
              })
              .pipe(
                Effect.flatMap((response) => response.text),
                // tool_search answers over SSE, after its list_changed notification.
                Effect.map((text) =>
                  text
                    .split("\n")
                    .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                    .map(
                      (line) =>
                        JSON.parse(line.replace(/^data: /u, "")) as {
                          readonly id?: number;
                          readonly result?: {
                            readonly tools?: ReadonlyArray<{ readonly name: string }>;
                            readonly structuredContent?: unknown;
                          };
                          readonly error?: { readonly message: string };
                        },
                    )
                    .find((message) => message.id === 2)!,
                ),
              );
          return {
            listed: rpc("tools/list", {}).pipe(
              Effect.map((body) => body.result!.tools!.map((listed) => listed.name).sort()),
            ),
            call: (name: string) =>
              rpc("tools/call", { name, arguments: {} }).pipe(
                Effect.map((body) =>
                  body.error === undefined ? body.result?.structuredContent : body.error.message,
                ),
              ),
            search: (query: string) =>
              rpc("tools/call", { name: "tool_search", arguments: { query } }).pipe(
                Effect.map((body) => body.result?.structuredContent),
              ),
          };
        });
      const listed = yield* session("listed");
      const listedDeferring = yield* session("listedDeferring", "deferred");
      const plain = yield* session("plain");
      const plainDeferring = yield* session("plainDeferring", "deferred");
      const everything = ["delegate_task", "report_back", "schedule_task"];

      // With no scope registered, every thread lists what upstream lists.
      expect(yield* listed.listed).toEqual(everything);
      expect(yield* plain.listed).toEqual(everything);
      expect(yield* plainDeferring.listed).toEqual(["delegate_task", "tool_search"]);

      const registration = yield* Scope.make();
      yield* holder
        .register({
          listOf: (threadId) =>
            threadId === "thread-listed" || threadId === "thread-listedDeferring"
              ? new Set(["schedule_task", "report_back"])
              : undefined,
          isKept: (name) => name === "report_back",
        })
        .pipe(Scope.provide(registration));

      // A thread with a list lists it, deferring none, and calls nothing else.
      expect(yield* listed.listed).toEqual(["report_back", "schedule_task"]);
      expect(yield* listedDeferring.listed).toEqual(["report_back", "schedule_task"]);
      expect(yield* listed.call("report_back")).toEqual({ ok: true });
      expect(yield* listed.call("schedule_task")).toEqual({ ok: true });
      expect(yield* listed.call("delegate_task")).toContain("not found");
      expect(yield* listedDeferring.call("tool_search")).toContain("not found");

      // A thread with none lists and calls what it did, but a tool kept to the lists.
      expect(yield* plain.listed).toEqual(["delegate_task", "schedule_task"]);
      expect(yield* plain.call("delegate_task")).toEqual({ ok: true });
      expect(yield* plain.call("report_back")).toContain("not found");
      expect(yield* plainDeferring.listed).toEqual(["delegate_task", "tool_search"]);
      expect(yield* plainDeferring.search("report")).toEqual({ tools: [] });
      expect(yield* plainDeferring.search("schedule")).toEqual({
        tools: [{ name: "schedule_task", description: "Schedules a task." }],
      });

      // Once the scope is released, every thread lists what upstream lists again.
      yield* Scope.close(registration, Exit.void);
      expect(yield* listed.listed).toEqual(everything);
      expect(yield* plain.listed).toEqual(everything);
      expect(yield* plain.call("report_back")).toEqual({ ok: true });

      // One scope at a time.
      const first = yield* Scope.make();
      const scope = { listOf: () => undefined, isKept: () => false };
      yield* holder.register(scope).pipe(Scope.provide(first));
      const second = yield* Effect.exit(
        holder.register(scope).pipe(Scope.provide(yield* Scope.make())),
      );
      expect(Exit.isFailure(second)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
