import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

// The real loader, bundled list, MCP server and routes, which the plugin itself never imports.
import * as McpHttpServer from "../../../../apps/server/src/mcp/McpHttpServer.ts";
import { bundledPlugins } from "../../../../apps/server/src/plugins/bundled.ts";
import * as ExtensionContract from "../../../../apps/server/src/plugins/ExtensionContract.ts";
import * as PluginLoader from "../../../../apps/server/src/plugins/PluginLoader.ts";
import * as ExtensionUi from "../../../../apps/server/src/plugins/ExtensionUi.ts";
import {
  Cause,
  Context,
  Effect,
  Exit,
  FileSystem,
  HttpServerRequest,
  HttpServerResponse,
  Layer,
  McpInvocationContext,
  McpSchema,
  McpServer,
  Path,
  ProjectService,
  SecureRandom,
  ServerConfig,
  ThreadManagementService,
} from "../host.ts";
import * as Delivery from "../stars/deliver.ts";
import { forAsks } from "../stars/forAsks.ts";
import * as Stars from "../stars/stars.ts";
import { at, fakeServer, type FakeMessage, run } from "../stars/testing.ts";
import * as Asks from "./asks.ts";
import type { Reply } from "./turns.ts";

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

const scopeOf = (
  caller: { readonly thread: string } | { readonly client: "full-access" },
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-1"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "session-1",
  thread:
    "thread" in caller
      ? {
          threadId: caller.thread as never,
          providerSessionId: "session-1",
          providerInstanceId: ProviderInstanceId.make("codex"),
        }
      : undefined,
  client:
    "client" in caller
      ? { sessionId: "client-1", label: "Client", access: caller.client }
      : undefined,
});

const DAY = 24 * 60 * 60_000;

/** The posters' projects the rows read, `AskRows.targetOf`'s spans, which the test's tracer counts. */
let targetReads = 0;
const countingTargets = Tracer.make({
  span: (options) => {
    if (options.name === "AskRows.targetOf") targetReads++;
    return new Tracer.NativeSpan(options);
  },
});

it.effect(
  "threads post, settle and list asks with the pult_ask tools, and the page draws them as rows it acts on through the extension's handler",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
      const server = yield* fakeServer;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const context = yield* Layer.build(
        PluginLoader.layer(bundledPlugins).pipe(
          Layer.provideMerge(ExtensionUi.layer),
          Layer.provideMerge(Layer.mergeAll(server.layer, McpHttpServer.layerInProcessMcpServer)),
        ),
      );
      const loader = Context.get(context, PluginLoader.PluginLoader);
      const mcp = Context.get(context, McpServer.McpServer);
      const tool = (
        name: string,
        scope: McpInvocationContext.McpInvocationScope,
        args: Record<string, unknown>,
      ) =>
        mcp.callTool({ name, arguments: args }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.map((result) => {
            const text = result.content[0];
            const body = text?.type === "text" ? JSON.parse(text.text) : undefined;
            return result.isError === true ? { refused: body.code, message: body.message } : body;
          }),
        );
      const as = (thread: string) => ({
        ask: (args: Record<string, unknown>) => tool("pult_ask", scopeOf({ thread }), args),
        settle: (id: string, text?: string) =>
          tool("pult_ask_settle", scopeOf({ thread }), {
            id,
            ...(text === undefined ? {} : { text }),
          }),
        list: (args: Record<string, unknown> = {}) =>
          tool("pult_ask_list", scopeOf({ thread }), args),
      });
      // Through the plugin's own route, inside this fiber, so its clock is the test's; the scopes
      // a write needs are the loader's to check, as `main.test.ts` drives it.
      const route = loader.route("pult")!;
      const send = (method: string, at: string, body?: unknown) =>
        Effect.gen(function* () {
          const response = yield* route(
            HttpServerRequest.fromWeb(
              new Request(`http://127.0.0.1/api/plugins/pult${at}`, {
                method,
                headers: { "content-type": "application/json" },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
              }),
            ),
            at,
            [AuthOrchestrationReadScope, AuthAccessWriteScope],
          );
          const text = yield* Effect.promise(() => HttpServerResponse.toWeb(response).text());
          return { status: response.status, body: text === "" ? undefined : JSON.parse(text) };
        });
      // The rows as a page follows them (`extensions.subscribeUi`), the last list the asks published.
      const ui = Context.get(context, ExtensionUi.ExtensionUi);
      let published: ReadonlyArray<Record<string, any>> = [];
      /** How many lists the asks published. */
      let lists = 0;
      // Each list and each send as it lands, for a step whose publish or notice an event or a timer forks.
      const landings = yield* Queue.unbounded<void>();
      yield* Effect.forkScoped(
        Stream.runForEach(ui.published, (list) =>
          Effect.suspend(() => {
            if (list.extension !== "pult" || list.slot !== "shelf-row") return Effect.void;
            published = list.items as typeof published;
            lists++;
            return Queue.offer(landings, undefined);
          }),
        ),
      );
      const sendToThread = server.threads.service.sendToThread;
      server.threads.service.sendToThread = ((input) =>
        sendToThread(input).pipe(
          Effect.tap(() => Queue.offer(landings, undefined)),
        )) as typeof sendToThread;
      /** Once `ready` holds, a publish or a send at a time. */
      const landed = Effect.fn(function* (ready: () => boolean) {
        while (!ready()) yield* Queue.take(landings);
      });
      const rows = Effect.map(
        Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow),
        () => published,
      );
      const rowsWhen = (ready: (list: typeof published) => boolean) =>
        Effect.map(
          landed(() => ready(published)),
          () => published,
        );
      /** A Send from the row's reply box, its page having shown `last` last: `{}`, or the refusal's words. */
      const reply = (key: string, last: string | undefined, text: string) =>
        ui
          .send({
            extension: "pult",
            slot: "shelf-row",
            key,
            ...(last === undefined ? {} : { last }),
            message: {
              text,
              attachments: [],
              model: null,
              runtimeMode: null,
              interactionMode: null,
            },
          })
          .pipe(Effect.match({ onFailure: (error) => error.message, onSuccess: (sent) => sent }));
      /** The row's page as last published. */
      const pageOf = (key: string) => published.find((each) => each.key === key)!.open.page;
      const act = (key: string, action: string, value?: string) =>
        ui
          .act({
            extension: "pult",
            slot: "shelf-row",
            key,
            action,
            ...(value === undefined ? {} : { value }),
          })
          .pipe(
            Effect.flip,
            Effect.map((error) => error.message),
            Effect.orElseSucceed(() => "done"),
          );
      /**
       * The action's `then` as the row last published declares it, and a check that the row the next
       * publish shows is the one it drew, times aside.
       */
      const declared = (key: string, action: string) => {
        const row = published.find((each) => each.key === key)!;
        const { then } =
          action === "reply"
            ? row.open.page.reply
            : row.actions.find((each: { id: string }) => each.id === action);
        expect(then).toBeDefined();
        const drawn = ({ shelf, status }: Record<string, any>) => ({
          shelf,
          icon: status.icon,
          label: status.label,
          time: status.time?.as,
        });
        return Effect.map(rows, (list) =>
          expect(drawn(list.find((each) => each.key === key)!)).toEqual(drawn(then)),
        );
      };
      const commit = (
        type: "thread.settled" | "thread.unsettled" | "thread.archived",
        threadId: string,
      ) =>
        Effect.forEach(server.threads.events.items, ({ queue }) =>
          Queue.offer(queue, {
            type,
            id: `event:${type}:${threadId}`,
            threadId,
            occurredAt: at("2026-11-10T13:00:00.000Z"),
            payload: {},
          } as never),
        );

      // An older page reads `asks` gone from `about` as no asks.
      expect((yield* send("GET", "/about")).body.features).not.toContain("asks");

      // What agents see of the asks, pinned: the three tools as `tools/list` lists them, and a refusal's text.
      expect(
        mcp.tools
          .filter((entry) => entry.tool.name.startsWith("pult_ask"))
          .map((entry) => JSON.parse(JSON.stringify(entry.tool))),
      ).toMatchInlineSnapshot(`
        [
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": false,
              "openWorldHint": true,
              "readOnlyHint": false,
              "title": "Ask the user",
            },
            "description": "Ask the user for one thing you need from them in Pult: the ask waits in the user's Inbox until they answer or settle it. An ask is a folder of turns, each a Markdown message written once and never changed. \`text\` is your turn: without an \`id\` it opens a new ask, whose \`title\` defaults to the text's first line; name any file the user should read by its path in the text. The user answers with a turn of their own: it comes as a message to this conversation (for a Star, to the channel that asked last) opening \`[In reply to your ask <id> "<title>", its turns in <folder>…]\` and holding that turn alone, its citations quoted and its attachments linked by path. The user does not follow your conversation from the ask, so answer on the ask: \`pult_ask\` with its \`id\` and your answer as \`text\` adds your turn and returns the ask to the user's Inbox, and reopens a settled one. To change what you ask, say so in a new turn; a \`title\` passed with it replaces the ask's title. The result's \`folder\` holds every turn, \`bundle.md\` the first and \`comments/<UTC time>-<author>.md\` the rest in name order, with the user's attachments beside \`bundle.md\`: read them when you need the rounds before. If the user settles the ask, a message opening \`[From Pult, about your ask <id> "<title>"…]\` tells you so; a settle that crossed your new turn is refused, though its message may still reach you, and the ask stays open. A message opening the same way also tells you, once per turn of the user's, when the run that received it ended with the ask neither answered nor settled. A thread's ask, unlike a Star's, also reads as settled while its thread is settled, answered or not; a delegated task's thread, unless held open (pinned or kept active, for example), settles by itself soon after its run ends and its parent, if on this server, has the result. Settle an ask with \`pult_ask_settle\` once it is answered or no longer needed; a settled ask is kept.",
            "inputSchema": {
              "properties": {
                "id": {
                  "description": "One of your own asks, to add a turn to it.",
                  "type": "string",
                },
                "replies": {
                  "description": "1 to 4 reply options, each a distinct single line of at most 200 characters, offered above the reply input. A click fills the input, the user may edit it before sending, and the reply arrives as any reply does: nothing tells you which option was clicked. Each turn of yours replaces them; left out, the ask has none.",
                  "items": {
                    "type": "string",
                  },
                  "type": "array",
                },
                "text": {
                  "description": "Your turn, in Markdown: what you ask or, with an \`id\`, your answer or what changed.",
                  "maxLength": 120000,
                  "type": "string",
                },
                "title": {
                  "description": "One line; a new ask takes its text's first line by default. With an \`id\`, replaces the ask's title.",
                  "type": "string",
                },
              },
              "required": [
                "text",
              ],
              "type": "object",
            },
            "name": "pult_ask",
            "outputSchema": {
              "additionalProperties": true,
              "properties": {
                "folder": {
                  "type": "string",
                },
                "id": {
                  "type": "string",
                },
                "status": {
                  "anyOf": [
                    {
                      "enum": [
                        "posted",
                      ],
                      "type": "string",
                    },
                  ],
                },
              },
              "required": [
                "id",
                "status",
                "folder",
              ],
              "type": "object",
            },
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": false,
              "openWorldHint": true,
              "readOnlyHint": false,
              "title": "Settle an ask",
            },
            "description": "Settle one of your own asks in Pult (for a Star, an ask of any of its channels) once it is answered or no longer needed: it leaves the user's Inbox for Settled, and nobody is told. \`text\` is a closing turn, saying how it ended; it is the one turn of yours that does not return the ask to the Inbox. A settled ask is kept, and \`pult_ask\` with its \`id\` reopens it.",
            "inputSchema": {
              "properties": {
                "id": {
                  "type": "string",
                },
                "text": {
                  "description": "A closing turn, shown last on the settled ask's page.",
                  "type": "string",
                },
              },
              "required": [
                "id",
              ],
              "type": "object",
            },
            "name": "pult_ask_settle",
            "outputSchema": {
              "additionalProperties": true,
              "properties": {
                "id": {
                  "type": "string",
                },
                "status": {
                  "anyOf": [
                    {
                      "enum": [
                        "settled",
                      ],
                      "type": "string",
                    },
                  ],
                },
              },
              "required": [
                "id",
                "status",
              ],
              "type": "object",
            },
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": false,
              "openWorldHint": true,
              "readOnlyHint": true,
              "title": "List asks",
            },
            "description": "The asks posted in Pult on this server, by default your own: for a Star, every channel's. Name a Star by \`star\` (its id, with \`channel\` for one of its channels) or a thread by \`thread\` to list theirs. Each row has its \`status\`: \`posted\` (in the user's Inbox, waiting on the user), \`replied\` (the user's turn is the last, waiting on the poster), \`snoozed\` (until \`snoozedUntil\`), or \`settled\` (\`settled\` is when, its thread's settle for a thread's ask while that thread is settled); settled asks are listed only with \`settled: true\`. Each row's \`folder\` holds the ask's turns, \`bundle.md\` the first and \`comments/\` the rest in name order: read them for the exchange so far. Work started from a linked environment lists only its own.",
            "inputSchema": {
              "properties": {
                "channel": {
                  "description": "One of the Star's channels, a slug.",
                  "pattern": "^[a-z0-9][a-z0-9-]{0,50}$",
                  "type": "string",
                },
                "settled": {
                  "description": "Whether to list settled asks too.",
                  "type": "boolean",
                },
                "star": {
                  "description": "A Star's id.",
                  "type": "string",
                },
                "thread": {
                  "type": "string",
                },
              },
              "type": "object",
            },
            "name": "pult_ask_list",
            "outputSchema": {
              "additionalProperties": true,
              "properties": {
                "asks": {
                  "items": {
                    "additionalProperties": true,
                    "properties": {
                      "folder": {
                        "type": "string",
                      },
                      "id": {
                        "type": "string",
                      },
                      "posted": {
                        "type": "string",
                      },
                      "poster": {
                        "anyOf": [
                          {
                            "additionalProperties": true,
                            "properties": {
                              "channel": {
                                "pattern": "^[a-z0-9][a-z0-9-]{0,50}$",
                                "type": "string",
                              },
                              "star": {
                                "type": "string",
                              },
                            },
                            "required": [
                              "star",
                              "channel",
                            ],
                            "type": "object",
                          },
                          {
                            "additionalProperties": true,
                            "properties": {
                              "thread": {
                                "type": "string",
                              },
                            },
                            "required": [
                              "thread",
                            ],
                            "type": "object",
                          },
                        ],
                      },
                      "replied": {
                        "anyOf": [
                          {
                            "type": "string",
                          },
                          {
                            "type": "null",
                          },
                        ],
                      },
                      "replies": {
                        "items": {
                          "type": "string",
                        },
                        "type": "array",
                      },
                      "settled": {
                        "anyOf": [
                          {
                            "type": "string",
                          },
                          {
                            "type": "null",
                          },
                        ],
                      },
                      "snoozedUntil": {
                        "anyOf": [
                          {
                            "type": "string",
                          },
                          {
                            "type": "null",
                          },
                        ],
                      },
                      "status": {
                        "enum": [
                          "posted",
                          "replied",
                          "snoozed",
                          "settled",
                        ],
                        "type": "string",
                      },
                      "title": {
                        "type": "string",
                      },
                    },
                    "required": [
                      "id",
                      "title",
                      "status",
                      "folder",
                      "poster",
                      "posted",
                      "replied",
                      "snoozedUntil",
                      "settled",
                      "replies",
                    ],
                    "type": "object",
                  },
                  "type": "array",
                },
              },
              "required": [
                "asks",
              ],
              "type": "object",
            },
          },
        ]
      `);

      // A Star, its conversation with the user open and warm; a worker in a repository's worktree.
      const root = path.join(server.directory, "star");
      yield* fs.makeDirectory(path.join(root, ".pult"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, ".pult/star.yaml"),
        'id: "vega-id"\nname: "Vega"\ntint: "amber"\ncreated: "2026-11-10T09:00:00.000Z"\n',
      );
      const vega = yield* server.projects.service.create({
        projectId: ProjectId.make("p-star"),
        title: "Vega",
        workspaceRoot: root,
      });
      const vegaUser = server.threads.add(
        vega.id,
        "vega-user",
        {
          createdAt: at("2026-11-10T12:50:00.000Z"),
          promptCacheExpiresAt: at("2026-11-10T13:30:00.000Z"),
          runtimeMode: "auto",
          activeRunId: RunId.make("vega-user-run"),
        },
        [run("vega-user-run", "completed")],
      );
      const repo = yield* server.projects.service.create({
        projectId: ProjectId.make("p-repo"),
        title: "Repo",
        workspaceRoot: `${server.tmp}/repo`,
        createWorkspaceRootIfMissing: true,
      });
      const worker = server.threads.add(repo.id, "worker", {
        activeRunId: RunId.make("worker-run"),
      });
      const star = as("vega-user");
      const work = as("worker");
      expect(
        yield* mcp
          .callTool({ name: "pult_ask", arguments: { text: " " } })
          .pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              scopeOf({ thread: "worker" }),
            ),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          ),
      ).toMatchInlineSnapshot(`
        CallToolResult {
          "content": [
            {
              "text": "{"_tag":"OrchestratorMcpFailure","code":"invalid_request","message":"\`text\` is empty: write what you ask."}",
              "type": "text",
            },
          ],
          "isError": true,
        }
      `);

      // A Star's ask is a folder in the asks folder, registered as a hidden project: its first turn as written, its state beside it.
      const asksFolder = path.join(server.tmp, ".pult", "asks");
      const inFolder = (id: string, file: string) =>
        fs.readFileString(path.join(asksFolder, `${id}.ask`, file));
      const posted = yield* star.ask({
        text: "# Which crate?\n\nserde or miniserde.",
        replies: [" serde ", "miniserde"],
      });
      expect(posted).toEqual({
        id: "which-crate",
        status: "posted",
        folder: path.join(asksFolder, "which-crate.ask"),
      });
      expect(yield* inFolder(posted.id, "bundle.md")).toBe("# Which crate?\n\nserde or miniserde.");
      expect(yield* inFolder(posted.id, "state.yaml")).toMatchInlineSnapshot(`
        "title: "Which crate?"
        star: "vega-id"
        channel: "main"
        waiting-on: user
        opened: "2026-11-10T13:00:00.000Z"
        posted: "2026-11-10T13:00:00.000Z"
        replies: ["serde","miniserde"]
        "
      `);
      const project = server.projects.shells.find((each) => each.workspaceRoot === asksFolder);
      expect((yield* send("GET", "/stars")).body.hidden).toEqual([vega.id, project?.id]);
      // A thread's later turn is a file of its own, and its `title` the ask's from then on; its id stays.
      yield* TestClock.adjust(1000);
      const filed = yield* work.ask({ text: "## Ship the parser?\n\nIt passes." });
      expect(filed.id).toBe("ship-the-parser");
      yield* TestClock.adjust(1000);
      expect(
        yield* work.ask({
          id: filed.id,
          text: "It passes on CI too.",
          title: "Ship  it?",
          replies: ["Ship it"],
        }),
      ).toEqual(filed);
      expect(yield* inFolder(filed.id, "bundle.md")).toBe("## Ship the parser?\n\nIt passes.");
      expect(yield* inFolder(filed.id, "comments/2026-11-10T130002Z-poster.md")).toBe(
        "It passes on CI too.",
      );
      expect(yield* inFolder(filed.id, "state.yaml")).toMatchInlineSnapshot(`
        "title: "Ship it?"
        thread: "worker"
        waiting-on: user
        opened: "2026-11-10T13:00:01.000Z"
        posted: "2026-11-10T13:00:02.000Z"
        replies: ["Ship it"]
        "
      `);
      const vegaMark = {
        named: "star-mark",
        star: "vega-id",
        channel: "main",
        fallback: { icon: "account", label: "Star" },
      };
      const starRow = {
        key: posted.id,
        shelf: "inbox",
        title: "Which crate?",
        // One ask icon on the card and the tab; the Inbox status, the same icon, is drawn without it.
        icon: "comment-unresolved",
        poster: vegaMark,
        status: {
          icon: "comment-unresolved",
          label: "Ask",
          time: { at: "2026-11-10T13:00:00.000Z", as: "age" },
        },
        // Each action declares the row it leaves, which the page draws at the click.
        actions: [
          {
            id: "snooze",
            label: "Snooze",
            icon: "clock",
            input: { kind: "instant", label: "Snooze until" },
            then: {
              shelf: "snoozed",
              status: { icon: "bell-slash", label: "Snoozed", time: { of: "input", as: "clock" } },
            },
          },
          {
            id: "settle",
            label: "Settle",
            icon: "check",
            text: true,
            then: {
              shelf: "settled",
              status: { icon: "check", label: "Settled", time: { of: "click", as: "age" } },
            },
          },
        ],
        // A click opens its page of turns, the reply box under them keeping its draft in the Star's project.
        open: {
          page: {
            turns: [
              {
                file: path.join(posted.folder, "bundle.md"),
                author: vegaMark,
                at: "2026-11-10T13:00:00.000Z",
              },
            ],
            reply: {
              project: vega.id,
              placeholder: "Write your reply",
              chips: [
                { label: "serde", text: "serde" },
                { label: "miniserde", text: "miniserde" },
              ],
              then: {
                shelf: "working",
                status: { icon: "comment", label: "Replied", time: { of: "click", as: "age" } },
              },
            },
          },
        },
      };
      // The activation's build had no asks. Each post read its new poster's project; a later turn reads none.
      yield* landed(() => targetReads >= 2);
      expect(yield* rows).toEqual([
        starRow,
        expect.objectContaining({
          key: filed.id,
          shelf: "inbox",
          title: "Ship it?",
          poster: { thread: "worker" },
          open: {
            page: expect.objectContaining({
              turns: [
                expect.objectContaining({ author: { thread: "worker" } }),
                {
                  file: path.join(filed.folder, "comments/2026-11-10T130002Z-poster.md"),
                  author: { thread: "worker" },
                  at: "2026-11-10T13:00:02.000Z",
                },
              ],
              reply: expect.objectContaining({
                project: repo.id,
                chips: [{ label: "Ship it", text: "Ship it" }],
              }),
            }),
          },
        }),
      ]);
      expect(targetReads).toBe(2);

      // An id is its first title's slug, cut at a word; one taken takes the next number, and a title with none is `ask`.
      const ids: Array<string> = [];
      for (const title of [
        "Ship the parser?",
        "Ship the parser!",
        "Déjà vu: is this the fortieth character of it?",
        "x".repeat(50),
        "Что дальше?",
      ]) {
        const { id } = yield* work.ask({ text: "One of many.", title });
        ids.push(id);
        yield* work.settle(id);
      }
      expect(ids).toEqual([
        "ship-the-parser-2",
        "ship-the-parser-3",
        "deja-vu-is-this-the-fortieth-character",
        "x".repeat(40),
        "ask",
      ]);
      // Settled ones are kept out of the rows' way here.
      for (const id of ids)
        yield* fs.remove(path.join(asksFolder, `${id}.ask`), { recursive: true });

      // What a post and a settle refuse.
      const refusals = [
        yield* work.ask({ text: "  \n" }),
        yield* work.ask({ text: "x", title: " " }),
        yield* work.ask({ text: "x", id: "none" }),
        yield* work.ask({ text: "x", id: "../asks/which-crate" }),
        yield* work.ask({ text: "Mine now", id: posted.id }),
        yield* work.settle(posted.id),
        yield* work.settle(filed.id, ""),
        yield* work.settle(filed.id, "x".repeat(120001)),
      ];
      expect(refusals.map((each) => each.refused)).toEqual(
        Array(refusals.length).fill("invalid_request"),
      );
      expect(refusals.map((each) => each.message)).toMatchInlineSnapshot(`
        [
          "\`text\` is empty: write what you ask.",
          "\`title\` is empty: write one line, or leave it out.",
          "No ask has the id "none" on this server: it was never posted here, or it went with its thread, archived or deleted.",
          "No ask has the id "../asks/which-crate" on this server: it was never posted here, or it went with its thread, archived or deleted.",
          "The ask "which-crate" is not yours: you may add a turn only to your own.",
          "The ask "which-crate" is not yours: you may settle only your own.",
          "\`text\` is empty: write your closing turn, or leave it out.",
          "\`text\` is 120001 characters: at most 120000; put the long part in a file and name it by its path.",
        ]
      `);
      // Reply options break a rule whole: none is dropped or cut.
      const brokenReplies = [
        [[], "pass 1 to 4"],
        [["a", "b", "c", "d", "e"], "pass 1 to 4"],
        [["a", "  "], "option 2 is empty"],
        [["a\nb"], "single line"],
        [[`${"x".repeat(200)} `], "at most 200"],
        [["a", " a "], "option 2 repeats option 1"],
      ] as const;
      for (const [replies, rule] of brokenReplies) {
        const answer = yield* work.ask({ text: "Options", replies });
        expect(answer).toMatchObject({
          refused: "invalid_request",
          message: expect.stringContaining(rule),
        });
      }

      // Lists: by default the caller's own, a Star's every channel; another's by name.
      expect((yield* star.list()).asks).toEqual([
        {
          id: posted.id,
          title: "Which crate?",
          status: "posted",
          folder: posted.folder,
          poster: { star: "vega-id", channel: "main" },
          posted: "2026-11-10T13:00:00.000Z",
          replied: null,
          snoozedUntil: null,
          settled: null,
          replies: ["serde", "miniserde"],
        },
      ]);
      expect((yield* work.list()).asks.map((each: { id: string }) => each.id)).toEqual([filed.id]);
      expect((yield* work.list({ star: "vega-id", channel: "work" })).asks).toEqual([]);
      expect((yield* star.list({ thread: "worker" })).asks).toHaveLength(1);
      expect((yield* work.list({ channel: "user" })).refused).toBe("invalid_request");

      // The rows' actions: snoozed until a time and woken, settled telling the poster, un-settled;
      // what asks do not have refused by name.
      expect(yield* act(posted.id, "wave")).toBe(
        'The item "' + posted.id + '" has no action "wave".',
      );
      expect(yield* act("nobody", "settle")).toContain('no item "nobody"');
      const until = "2026-11-11T09:00:00.000Z";
      const beforeActs = targetReads;
      const snoozing = declared(posted.id, "snooze");
      expect(yield* act(posted.id, "snooze", "2026-11-11T09:00:00Z")).toBe("done");
      yield* snoozing;
      expect((yield* rows)[0]).toMatchObject({
        shelf: "snoozed",
        status: { icon: "bell-slash", time: { at: until, as: "clock" } },
        actions: [{ id: "wake" }],
      });
      const waking = declared(posted.id, "wake");
      expect(yield* act(posted.id, "wake")).toBe("done");
      yield* waking;
      expect((yield* rows)[0]).toMatchObject({ shelf: "inbox" });
      // An action reads no poster's project, nor does its Star's conversation settling.
      vegaUser.shell = {
        ...vegaUser.shell,
        settledOverride: "settled",
        settledAt: at("2026-11-10T13:00:03.000Z"),
      };
      yield* commit("thread.settled", "vega-user");
      vegaUser.shell = { ...vegaUser.shell, settledOverride: null, settledAt: null };
      yield* commit("thread.unsettled", "vega-user");
      yield* rows;
      expect(targetReads).toBe(beforeActs);
      const settling = declared(posted.id, "settle");
      expect(yield* act(posted.id, "settle")).toBe("done");
      yield* settling;
      expect((yield* rows)[0]).toMatchObject({
        shelf: "settled",
        status: { icon: "check", time: { at: "2026-11-10T13:00:02.000Z" } },
        actions: [{ id: "unsettle" }],
      });
      expect(server.threads.messages.at(-1)).toMatchObject({
        threadId: "vega-user",
        text: "The user settled this ask without commenting on it. `pult_ask` with its id reopens it.",
        header: {
          extension: "pult",
          line: `[From Pult, about your ask ${posted.id} "Which crate?", to your channel main]`,
          caption: {
            reply: false,
            lead: "From Pult, about the ask",
            name: "Which crate?",
            open: { row: posted.id },
            note: null,
          },
        },
        createdBy: "agent",
        creationSource: "server",
      });
      // Told once: a settle of a settled ask changes nothing.
      const told = server.threads.messages.length;
      yield* act(posted.id, "settle");
      expect(server.threads.messages).toHaveLength(told);
      expect((yield* star.list()).asks).toEqual([]);
      expect((yield* star.list({ settled: true })).asks).toMatchObject([{ status: "settled" }]);
      const unsettling = declared(posted.id, "unsettle");
      expect(yield* act(posted.id, "unsettle")).toBe("done");
      yield* unsettling;
      expect((yield* star.list()).asks).toMatchObject([{ status: "posted" }]);
      // Its poster's settle keeps its snooze, so while that runs an un-settle leaves it snoozed.
      yield* act(posted.id, "snooze", "2026-11-10T14:00:00.000Z");
      expect(yield* star.settle(posted.id)).toEqual({ id: posted.id, status: "settled" });
      yield* rows;
      const resnoozing = declared(posted.id, "unsettle");
      expect(yield* act(posted.id, "unsettle")).toBe("done");
      yield* resnoozing;
      expect((yield* rows)[0]).toMatchObject({
        shelf: "snoozed",
        status: { time: { at: "2026-11-10T14:00:00.000Z", as: "clock" } },
      });

      // A closing turn is the poster's latest, and settles the ask telling nobody; a settled one takes none.
      yield* TestClock.adjust(60_000);
      expect(yield* star.settle(posted.id, "Going with serde and derive.")).toEqual({
        id: posted.id,
        status: "settled",
      });
      expect(yield* inFolder(posted.id, "comments/2026-11-10T130102Z-poster.md")).toBe(
        "Going with serde and derive.",
      );
      expect((yield* star.list({ settled: true })).asks).toMatchObject([
        { status: "settled", posted: "2026-11-10T13:01:02.000Z", replies: [] },
      ]);
      expect((yield* star.settle(posted.id, "Again")).message).toContain("already settled");
      expect((yield* rows).find((each) => each.key === posted.id)).toMatchObject({
        shelf: "settled",
      });
      expect(server.threads.messages).toHaveLength(told);
      // A new turn reopens it, into the Inbox from its snooze too, with that turn's replies alone.
      yield* TestClock.adjust(1000);
      expect(
        yield* star.ask({ id: posted.id, text: "Derive or not?", replies: ["Derive"] }),
      ).toEqual(posted);
      expect((yield* star.list()).asks).toMatchObject([
        {
          id: posted.id,
          title: "Which crate?",
          status: "posted",
          replies: ["Derive"],
          snoozedUntil: null,
          settled: null,
        },
      ]);
      expect((yield* rows).find((each) => each.key === posted.id)).toMatchObject({
        shelf: "inbox",
        status: { time: { at: "2026-11-10T13:01:03.000Z" } },
      });

      // The user's turn from the page's reply box names the last turn the page showed, and is answered with no thread: the page stays.
      const reopened = pageOf(posted.id);
      expect(
        reopened.turns.map(({ file, at }: { file: string; at: string }) => [file, at]),
      ).toEqual([
        [path.join(posted.folder, "bundle.md"), "2026-11-10T13:00:00.000Z"],
        [
          path.join(posted.folder, "comments/2026-11-10T130102Z-poster.md"),
          "2026-11-10T13:01:02.000Z",
        ],
        [
          path.join(posted.folder, "comments/2026-11-10T130103Z-poster.md"),
          "2026-11-10T13:01:03.000Z",
        ],
      ]);
      expect(reopened.reply.chips).toEqual([{ label: "Derive", text: "Derive" }]);
      // A send naming no turn is no reply box's, refused before it reaches the asks.
      expect(yield* reply(posted.id, undefined, "Derive")).toBe(
        `The item "${posted.id}" is now answered in a reply box. Open it again to send.`,
      );
      yield* TestClock.adjust(1000);
      const replying = declared(posted.id, "reply");
      expect(yield* reply(posted.id, reopened.turns.at(-1).file, "Derive")).toEqual({});
      yield* replying;
      const answered = path.join(posted.folder, "comments/2026-11-10T130104Z-user.md");
      expect((yield* rows).find((each) => each.key === posted.id)).toMatchObject({
        shelf: "working",
        status: { icon: "comment", time: { at: "2026-11-10T13:01:04.000Z" } },
        open: { page: { reply: { chips: [] } } },
      });
      expect(pageOf(posted.id).turns.at(-1)).toEqual({
        file: answered,
        author: { user: true },
        at: "2026-11-10T13:01:04.000Z",
      });
      // One sent from a page that had not shown the poster's newer turn crosses it: the ask stays in the Inbox, the turn kept in order.
      yield* TestClock.adjust(1000);
      yield* star.ask({ id: posted.id, text: "With derive, then?" });
      yield* TestClock.adjust(1000);
      expect(yield* reply(posted.id, answered, "Yes")).toEqual({});
      expect((yield* rows).find((each) => each.key === posted.id)).toMatchObject({
        shelf: "inbox",
        status: { icon: "comment-unresolved" },
      });
      expect(
        pageOf(posted.id)
          .turns.slice(-3)
          .map(({ author }: { author: unknown }) => author),
      ).toEqual([{ user: true }, vegaMark, { user: true }]);
      // A reply to a settled ask un-settles it, into Working.
      expect(yield* act(posted.id, "settle")).toBe("done");
      yield* TestClock.adjust(1000);
      const reopening = declared(posted.id, "reply");
      expect(yield* reply(posted.id, pageOf(posted.id).turns.at(-1).file, "Reopening it.")).toEqual(
        {},
      );
      yield* reopening;
      expect((yield* star.list()).asks).toMatchObject([{ id: posted.id, status: "replied" }]);

      // A settle that crosses its poster's new turn, as Pult tells the poster, settles nothing.
      const sendOnce = server.threads.service.sendToThread;
      server.threads.service.sendToThread = ((input) => {
        server.threads.service.sendToThread = sendOnce;
        return TestClock.adjust(1000).pipe(
          Effect.andThen(work.ask({ id: filed.id, text: "Shipped. Tag it too?" })),
          Effect.andThen(sendOnce(input)),
        );
      }) as typeof sendOnce;
      expect(yield* act(filed.id, "settle")).toBe(
        "The ask was asked again as you settled it, so it is not settled: settle it again if you mean the ask as asked now.",
      );
      // A plain thread is told in its own thread.
      expect(server.threads.messages.at(-1)).toMatchObject({
        threadId: "worker",
        header: { line: `[From Pult, about your ask ${filed.id} "Ship it?"]` },
      });
      expect((yield* work.list()).asks).toMatchObject([{ id: filed.id, status: "posted" }]);

      // A plain thread's asks follow it: settled while it is, gone once archived, each told by its event.
      worker.shell = {
        ...worker.shell,
        settledOverride: "settled",
        settledAt: at("2026-11-10T12:30:00.000Z"),
      };
      yield* commit("thread.settled", "worker");
      expect(
        (yield* rowsWhen((list) =>
          list.some((each) => each.key === filed.id && each.shelf === "settled"),
        )).find((each) => each.key === filed.id),
      ).toMatchObject({
        shelf: "settled",
        status: { time: { at: "2026-11-10T12:30:00.000Z" } },
      });
      // An un-settle the asks will refuse declares nothing, so the page never draws it.
      expect(published.find((each) => each.key === filed.id)!.actions).toEqual([
        { id: "unsettle", label: "Un-settle", icon: "discard" },
      ]);
      expect(yield* act(filed.id, "unsettle")).toBe(
        "The ask reads as settled because its thread is: un-settle the thread.",
      );
      // A turn whose delivery fails is taken back, and the page with it, though a publish during the delivery showed it.
      const shownTurns = pageOf(filed.id).turns.length;
      const deliverOnce = server.threads.service.sendToThread;
      server.threads.service.sendToThread = (() => {
        server.threads.service.sendToThread = deliverOnce;
        return commit("thread.unsettled", "worker").pipe(
          Effect.andThen(rowsWhen(() => pageOf(filed.id).turns.length === shownTurns + 1)),
          Effect.andThen(
            Effect.fail({ _tag: "ThreadGone", message: "The thread is gone." } as const),
          ),
        );
      }) as unknown as typeof deliverOnce;
      yield* TestClock.adjust(1000);
      expect(yield* reply(filed.id, pageOf(filed.id).turns.at(-1).file, "Lost.")).toContain(
        "Pult could not send the reply",
      );
      yield* rowsWhen(() => pageOf(filed.id).turns.length === shownTurns);
      // A reply is delivered to its thread, which un-settles it, so the ask leaves Settled too.
      yield* TestClock.adjust(1000);
      const unsettlingThread = declared(filed.id, "reply");
      expect(yield* reply(filed.id, pageOf(filed.id).turns.at(-1).file, "Tag it.")).toEqual({});
      yield* unsettlingThread;
      expect(worker.shell.settledOverride).toBeNull();
      worker.shell = { ...worker.shell, archivedAt: at("2026-11-10T12:40:00.000Z") };
      yield* commit("thread.archived", "worker");
      expect(
        (yield* rowsWhen((list) => list.every((each) => each.key !== filed.id))).map(
          (each) => each.key,
        ),
      ).toEqual([posted.id]);
      expect(yield* fs.exists(filed.folder)).toBe(false);

      // A thread a link paired below full access started posts and lists its own asks only.
      const linked = server.threads.add(repo.id, "linked", {
        activeRunId: RunId.make("linked-run"),
        linkOrigin: { sessionId: "link-1", label: "Laptop", access: "read-only" },
      });
      const fenced = as(linked.shell.id);
      const own = yield* fenced.ask({ text: "From afar" });
      expect((yield* fenced.list()).asks).toMatchObject([{ id: own.id, title: "From afar" }]);
      expect((yield* fenced.list({ star: "vega-id" })).refused).toBe("capability_denied");
      // A rebuild, here at its poster's event, reads each poster's project once, however many asks it posted.
      yield* fenced.ask({ text: "From afar, again" });
      yield* rows;
      const beforeRebuild = targetReads;
      yield* commit("thread.unsettled", linked.shell.id);
      yield* landed(() => targetReads > beforeRebuild);
      expect(yield* rows).toHaveLength(3);
      // The Star's too, as the rebuild reads every poster's.
      expect(targetReads - beforeRebuild).toBe(2);

      // A snooze's end moves its row back by itself.
      expect(yield* act(own.id, "snooze", "2026-11-10T15:00:00.000Z")).toBe("done");
      yield* TestClock.setTime(Date.parse("2026-11-10T15:00:01.000Z"));
      yield* rowsWhen((list) => list.some((each) => each.key === own.id && each.shelf === "inbox"));
      // The user's settle after a turn of theirs since the last is told again.
      expect(yield* act(posted.id, "settle")).toBe("done");
      expect(server.threads.messages.at(-1)).toMatchObject({
        threadId: "vega-user",
        text: "The user settled this ask after commenting on it. `pult_ask` with its id reopens it.",
      });
      // A settled ask is kept on Settled however long ago its settle, and nothing republishes the rows for it:
      // after a week and more, the next publish is the one a poster's event asks for.
      yield* rowsWhen((list) =>
        list.some((each) => each.key === posted.id && each.shelf === "settled"),
      );
      const listed = lists;
      yield* TestClock.adjust(8 * DAY);
      for (let second = 0; second < 5; second++) yield* TestClock.adjust(1000);
      yield* commit("thread.unsettled", linked.shell.id);
      yield* landed(() => lists > listed);
      yield* rows;
      expect(lists).toBe(listed + 1);
      expect(published.find((each) => each.key === posted.id)).toMatchObject({ shelf: "settled" });

      // An ask answered before turns were kept waits on its poster with no turn of the user's: un-settled, it goes to Working, with no chips.
      const before = path.join(asksFolder, "0123abcd.ask");
      yield* fs.makeDirectory(path.join(before, "comments"), { recursive: true });
      yield* fs.writeFileString(path.join(before, "bundle.md"), "Which port?");
      yield* fs.writeFileString(
        path.join(before, "state.yaml"),
        'title: "Which port?"\nthread: "linked"\nwaiting-on: poster\nopened: "2026-11-09T12:00:00.000Z"\nposted: "2026-11-09T12:00:00.000Z"\nsettled: "2026-11-09T13:00:00.000Z"\nreplies: ["8080"]\n',
      );
      yield* commit("thread.unsettled", linked.shell.id);
      yield* rowsWhen((list) => list.some((each) => each.key === "0123abcd"));
      const fromBefore = declared("0123abcd", "unsettle");
      expect(yield* act("0123abcd", "unsettle")).toBe("done");
      yield* fromBefore;
      expect((yield* rows).find((each) => each.key === "0123abcd")).toMatchObject({
        shelf: "working",
        open: { page: { reply: { chips: [] } } },
      });
      // An outside client is not offered the tools at all.
      const outside = yield* Effect.exit(
        tool("pult_ask_list", scopeOf({ client: "full-access" }), {}),
      );
      expect(Exit.isFailure(outside) && Cause.pretty(outside.cause)).toContain("not found");
    }).pipe(
      Effect.scoped,
      Effect.withTracer(countingTargets),
      // A server's environment, not the process's: an agent's shell carries its desktop app's.
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
        ),
      ),
    ),
);

/** The asks over the server's own contract, Stars and delivery, its stores faked: a Star with an open conversation, a worker's thread, the state files read, and `records` from before the folders. */
const asksAlone = Effect.fn(function* (
  records: ReadonlyArray<{ readonly id: string } & Record<string, unknown>> = [],
) {
  yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* fakeServer;
  const root = path.join(server.directory, "star");
  yield* fs.makeDirectory(path.join(root, ".pult"), { recursive: true });
  yield* fs.writeFileString(
    path.join(root, ".pult/star.yaml"),
    'id: "vega-id"\nname: "Vega"\ntint: "amber"\ncreated: "2026-11-10T09:00:00.000Z"\n',
  );
  const vega = yield* server.projects.service.create({
    projectId: ProjectId.make("p-star"),
    title: "Vega",
    workspaceRoot: root,
  });
  server.threads.add(
    vega.id,
    "vega-user",
    {
      createdAt: at("2026-11-10T12:50:00.000Z"),
      promptCacheExpiresAt: at("2027-11-10T13:30:00.000Z"),
      activeRunId: RunId.make("vega-user-run"),
    },
    [run("vega-user-run", "completed")],
  );
  const repo = yield* server.projects.service.create({
    projectId: ProjectId.make("p-repo"),
    title: "Repo",
    workspaceRoot: `${server.tmp}/repo`,
    createWorkspaceRootIfMissing: true,
  });
  const worker = server.threads.add(repo.id, "worker", {});
  const statesRead: Array<string> = [];
  const counted: FileSystem.FileSystem = {
    ...fs,
    readFileString: (file, encoding) =>
      Effect.suspend(() => {
        if (file.endsWith("/state.yaml")) statesRead.push(path.basename(path.dirname(file)));
        return fs.readFileString(file, encoding);
      }),
  };
  const dataDir = path.join(server.tmp, "data");
  yield* fs.makeDirectory(path.join(dataDir, "asks"), { recursive: true });
  for (const record of records)
    yield* fs.writeFileString(
      path.join(dataDir, "asks", `${record.id}.json`),
      JSON.stringify(record),
    );
  const built = yield* Layer.build(
    ExtensionUi.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(server.layer, McpHttpServer.layerInProcessMcpServer)),
    ),
  );
  const { asks, attachments, opensAsChip } = yield* Effect.gen(function* () {
    const deliverTo = yield* Delivery.make;
    const stars = yield* Stars.make;
    const config = yield* ServerConfig.ServerConfig;
    const host = ExtensionContract.make(
      "pult",
      dataDir,
      yield* Effect.context<McpServer.McpServer>(),
      {
        threads: yield* ThreadManagementService.ThreadManagementService,
        projects: yield* ProjectService.ProjectService,
        ui: yield* ExtensionUi.ExtensionUi,
        random: yield* SecureRandom.SecureRandom,
      },
    );
    const askStars = forAsks(stars, deliverTo(stars), path, config);
    return {
      asks: yield* Asks.make(host, askStars).pipe(
        Effect.provideService(FileSystem.FileSystem, counted),
      ),
      opensAsChip: askStars.opensAsChip,
      attachments: config.attachmentsDir,
    };
  }).pipe(Effect.provide(built));
  yield* fs.makeDirectory(attachments, { recursive: true });
  const folder = path.join(server.tmp, ".pult", "asks");
  /** The ask of `id` with its last turn's file, as its page shows it. */
  const shown = Effect.fn(function* (id: string) {
    const ask = (yield* asks.get(id))!;
    return { ask, last: ask.turns.at(-1)!.file };
  });
  const later = TestClock.adjust(1000);
  return {
    server,
    fs,
    path,
    asks,
    attachments,
    opensAsChip,
    folder,
    worker,
    shown,
    later,
    statesRead,
  };
});

const said = (text: string, more: Partial<Reply> = {}): Reply => ({
  text,
  attachments: [],
  ...more,
});

const vega = { star: "vega-id", channel: "main" };
const thread = { thread: "worker" };

const services = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
);

it.effect(
  "the user's turn is written with its citations and attachments, and its text alone delivered",
  () =>
    Effect.gen(function* () {
      const { server, fs, path, asks, attachments, folder, shown, later } = yield* asksAlone();
      const { id } = yield* asks.post(vega, { text: "# Which crate?\n\nserde or miniserde." });
      const dir = path.join(folder, `${id}.ask`);
      const upload = (uploadId: string, extension: string, bytes: string) =>
        fs.writeFileString(path.join(attachments, `${uploadId}.${extension}`), bytes);
      yield* upload("pending-00000000-0000-4000-8000-000000000001", "png", "first");
      yield* upload("pending-00000000-0000-4000-8000-000000000002", "png", "second");
      // A document's text is kept beside it, and is not the upload.
      yield* upload("pending-00000000-0000-4000-8000-000000000003-md", "md.txt", "its text");
      yield* upload("pending-00000000-0000-4000-8000-000000000003-md", "md", "third");
      const fileMarker = "[bundle.md L3](t3-context://v1/review-comment/review-comment_c1)";
      const quoteMarker =
        "[Assistant quote](t3-citation://v1/env-1/worker/message-1?text=All+green.&start=0&end=10&prefix=&suffix=&comment=Even+on+CI%3F)";
      const imageMarker = "[image.png](t3-context://v1/image/image_1)";
      yield* later;
      const { last } = yield* shown(id);
      const replied = yield* asks.reply(id, last, {
        text: `${fileMarker}\n${quoteMarker}\nAs in ${imageMarker} here.`,
        context: {
          version: 1,
          records: [
            {
              version: 1,
              contextId: "review-comment_c1",
              label: "bundle.md L3",
              kind: "review-comment",
              sectionId: "file:bundle.md",
              sectionTitle: "File comment",
              filePath: `${id}.ask/bundle.md`,
              startIndex: 2,
              endIndex: 2,
              rangeLabel: "L3",
              text: "Which is smaller?",
              diff: "serde or miniserde.",
              fenceLanguage: "md",
            },
            {
              version: 1,
              contextId: "image_1",
              label: "image.png",
              kind: "image",
              attachmentId: "pending-00000000-0000-4000-8000-000000000001",
              name: "image.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
        } as never,
        attachments: [
          {
            type: "image",
            id: "pending-00000000-0000-4000-8000-000000000001",
            name: "image.png",
            mimeType: "image/png",
            sizeBytes: 5,
          },
          {
            type: "image",
            id: "pending-00000000-0000-4000-8000-000000000002",
            name: "image.png",
            mimeType: "image/png",
            sizeBytes: 6,
          },
          {
            type: "file",
            id: "pending-00000000-0000-4000-8000-000000000003-md",
            name: "bundle.md",
            mimeType: "text/markdown",
            sizeBytes: 5,
          },
        ] as never,
      });
      const turn = path.join(dir, "comments/2026-11-10T130001Z-user.md");
      const text = [
        `> \`${dir}/bundle.md\` · L3\n>\n> serde or miniserde.`,
        "Which is smaller?",
        "> A message in the thread\n>\n> All green.",
        "Even on CI?",
        `As in ![image.png](<${dir}/image.png>) here.`,
        `![image.png](<${dir}/image-2.png>)`,
        `\`${dir}/bundle-2.md\``,
      ].join("\n\n");
      expect(yield* fs.readFileString(turn)).toBe(text);
      expect(yield* fs.readFileString(path.join(dir, "image.png"))).toBe("first");
      expect(yield* fs.readFileString(path.join(dir, "image-2.png"))).toBe("second");
      expect(yield* fs.readFileString(path.join(dir, "bundle-2.md"))).toBe("third");
      expect(yield* fs.readFileString(path.join(dir, "bundle.md"))).toBe(
        "# Which crate?\n\nserde or miniserde.",
      );
      expect(replied).toMatchObject({
        status: "replied",
        replied: "2026-11-10T13:00:01.000Z",
        turns: [
          { file: path.join(dir, "bundle.md"), by: "poster", at: "2026-11-10T13:00:00.000Z" },
          { file: turn, by: "user", at: "2026-11-10T13:00:01.000Z" },
        ],
      });
      expect(server.threads.messages).toHaveLength(1);
      expect(server.threads.messages[0]).toMatchObject({
        threadId: "vega-user",
        text,
        attachments: [],
        header: {
          extension: "pult",
          line: `[In reply to your ask ${id} "Which crate?", its turns in ${dir}, to your channel main]`,
          caption: {
            reply: true,
            lead: "Reply to the ask",
            name: "Which crate?",
            open: { row: id },
          },
        },
        createdBy: "user",
        creationSource: "web",
      });

      // A thread's goes into its own thread, under a line with no channel.
      const { id: filed } = yield* asks.post(thread, { text: "Ship it?" });
      yield* asks.reply(filed, (yield* shown(filed)).last, said("Yes"));
      expect(server.threads.messages.at(-1)).toMatchObject({
        threadId: "worker",
        text: "Yes",
        header: {
          line: `[In reply to your ask ${filed} "Ship it?", its turns in ${folder}/${filed}.ask]`,
        },
        createdBy: "user",
        creationSource: "web",
      });
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("a turn that is refused or not delivered leaves the ask as it was", () =>
  Effect.gen(function* () {
    const { server, fs, path, asks, attachments, opensAsChip, folder, shown, later } =
      yield* asksAlone();
    const { id } = yield* asks.post(thread, { text: "Ship it?" });
    yield* fs.writeFileString(
      path.join(attachments, "pending-00000000-0000-4000-8000-000000000001.png"),
      "image",
    );
    const image = {
      type: "image",
      id: "pending-00000000-0000-4000-8000-000000000001",
      name: "../a [1] 50%.png",
      mimeType: "image/png",
      sizeBytes: 5,
    } as never;
    const files = fs
      .readDirectory(path.join(folder, `${id}.ask`), { recursive: true })
      .pipe(Effect.map((names) => names.toSorted()));
    const state = fs.readFileString(path.join(folder, `${id}.ask`, "state.yaml"));
    const { last } = yield* shown(id);
    const before = { files: yield* files, state: yield* state };
    const refusal = (reply: Reply, from = last) =>
      asks.reply(id, from, reply).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );
    const sendToThread = server.threads.service.sendToThread;
    server.threads.service.sendToThread = (() =>
      Effect.fail({ _tag: "Refused", message: "no" })) as never;
    const refusals = [
      yield* refusal(said("Yes", { attachments: [image] })),
      yield* refusal(said("Yes"), "/elsewhere/bundle.md"),
      yield* refusal(said("Yes", { attachments: [{ ...(image as object), id: "none" } as never] })),
      yield* refusal(
        said("See [a](t3-context://v1/terminal/t)", {
          context: { version: 1, records: [{ kind: "terminal", contextId: "t" }] } as never,
        }),
      ),
    ];
    expect(refusals).toMatchInlineSnapshot(`
      [
        "Pult could not send the reply: no",
        "Pult could not send the reply: the page showed /elsewhere/bundle.md last, which is no turn of this ask.",
        "Pult could not send the reply: the attachment "../a [1] 50%.png" was removed or has expired.",
        "Pult could not send the reply: todo: a "terminal" in a turn, which holds text, citations and attachments",
      ]
    `);
    server.threads.service.sendToThread = sendToThread;
    expect({ files: yield* files, state: yield* state }).toEqual(before);
    expect(server.threads.messages).toEqual([]);

    // A name is kept as one of the folder's files, its link's label and destination whole.
    yield* later;
    yield* asks.reply(id, last, said("", { attachments: [image] }));
    expect(server.threads.messages[0]!.text).toBe(
      `![../a \\[1\\] 50%.png](<${folder}/${id}.ask/..-a [1] 50-.png>)`,
    );
    // A file no chip opens stays a link, whole with a backtick in its name; a chip's click would take `:12` for a line.
    yield* later;
    const textFile = (n: number, name: string) => ({
      type: "file",
      id: `pending-00000000-0000-4000-8000-00000000001${n}-md`,
      name,
      mimeType: "text/markdown",
      sizeBytes: 1,
    });
    const named = [textFile(1, "a`b.md"), textFile(2, "notes:12")];
    for (const each of named)
      yield* fs.writeFileString(path.join(attachments, `${each.id}.md`), "x");
    yield* asks.reply(id, last, said("", { attachments: named as never }));
    expect(server.threads.messages[1]!.text).toBe(
      `[a\\\`b.md](<${folder}/${id}.ask/a\`b.md>)\n\n[notes:12](<${folder}/${id}.ask/notes:12>)`,
    );
    // Spaces open as a chip in a home folder, where the asks are, but not a name with them and no extension.
    const home = "/Users/someone/.pult/asks/ship-it.ask";
    expect(
      ["plan.pdf", "my plan (2).pdf", "план работ.pdf", "my plan", "a, b.txt", "a`b.md"].map(
        (name) => opensAsChip(`${home}/${name}`),
      ),
    ).toEqual([true, true, true, false, false, false]);
    // A second turn of the user's in one second fails, and is not delivered, nor is the first changed.
    const after = yield* files;
    expect(yield* refusal(said("Again"))).toBe("Pult could not write the asks.");
    expect(yield* files).toEqual(after);
    expect(server.threads.messages).toHaveLength(2);
    expect(yield* asks.reply("none", last, said("Yes"))).toBeUndefined();
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect(
  "the user's turn waits on the poster, from Snoozed and Settled too, or on the user where it crossed the poster's",
  () =>
    Effect.gen(function* () {
      const { server, fs, path, asks, folder, worker, shown, later } = yield* asksAlone();
      const waitingOn = (id: string) =>
        Effect.map(
          fs.readFileString(path.join(folder, `${id}.ask`, "state.yaml")),
          (text) => /^waiting-on: (.*)$/m.exec(text)?.[1],
        );
      const { id } = yield* asks.post(vega, { text: "Which crate?" });
      const mine = () => true;

      // Written with the poster's latest turn shown, its last turn the poster's or then the user's own.
      yield* later;
      yield* asks.act(id, { kind: "snooze", until: "2026-12-24T09:00:00.000Z" });
      expect(yield* asks.reply(id, (yield* shown(id)).last, said("serde"))).toMatchObject({
        status: "replied",
        snoozedUntil: null,
      });
      yield* later;
      const { last: own } = yield* shown(id);
      expect(own).toContain("-user.md");
      expect(yield* asks.reply(id, own, said("With derive"))).toMatchObject({ status: "replied" });

      // One that crossed the poster's newer turn is kept in its order, and the ask stays in the Inbox.
      const { last: stale } = yield* shown(id);
      yield* later;
      yield* asks.post(vega, { id, text: "Which version?" });
      yield* later;
      const crossed = yield* asks.reply(id, stale, said("Or miniserde"));
      expect(crossed).toMatchObject({ status: "posted", replied: null });
      expect(crossed!.turns.map(({ by }) => by)).toEqual([
        "poster",
        "user",
        "user",
        "poster",
        "user",
      ]);
      expect(yield* waitingOn(id)).toBe("user");
      // So is one that crossed it as it was delivered.
      const sendToThread = server.threads.service.sendToThread;
      server.threads.service.sendToThread = ((input) => {
        server.threads.service.sendToThread = sendToThread;
        return later.pipe(
          Effect.andThen(asks.post(vega, { id, text: "Any version?" })),
          Effect.orDie,
          Effect.andThen(sendToThread(input)),
        );
      }) as typeof sendToThread;
      yield* later;
      expect(yield* asks.reply(id, (yield* shown(id)).last, said("1.0"))).toMatchObject({
        status: "posted",
      });

      // On a settled ask, it un-settles it: to Working where the closing turn was shown, else to the Inbox.
      const { last: open } = yield* shown(id);
      yield* later;
      yield* asks.settleOwn(id, mine, "Going with 1.0.");
      yield* later;
      expect((yield* shown(id)).ask).toMatchObject({ status: "settled" });
      expect(yield* asks.reply(id, (yield* shown(id)).last, said("Wait"))).toMatchObject({
        status: "replied",
        settled: null,
      });
      expect(yield* waitingOn(id)).toBe("poster");
      yield* later;
      yield* asks.settleOwn(id, mine, "Really 1.0.");
      // Its closing turn answered the user's.
      expect(yield* waitingOn(id)).toBe("user");
      yield* later;
      expect(yield* asks.reply(id, open, said("Crossed"))).toMatchObject({
        status: "posted",
        settled: null,
      });
      expect(yield* waitingOn(id)).toBe("user");

      // One settled only because its thread is needs nothing more than the delivery, though its Un-settle is refused.
      const { id: filed } = yield* asks.post(thread, { text: "Ship it?" });
      worker.shell = {
        ...worker.shell,
        settledOverride: "settled",
        settledAt: at("2026-11-10T13:00:05.000Z"),
      };
      yield* later;
      expect((yield* shown(filed)).ask).toMatchObject({ status: "settled", threadSettled: true });
      expect(yield* asks.act(filed, { kind: "unsettle" })).toEqual({
        refused: "The ask reads as settled because its thread is: un-settle the thread.",
      });
      expect(yield* asks.reply(filed, (yield* shown(filed)).last, said("Yes"))).toMatchObject({
        status: "replied",
        threadSettled: false,
      });
      expect(yield* waitingOn(filed)).toBe("poster");
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect(
  "the poster is told once of a turn its run left unanswered, and of none that crossed",
  () =>
    Effect.gen(function* () {
      const { server, asks, shown, later } = yield* asksAlone();
      // Each notice of Pult's as it is sent.
      const notices = yield* Queue.unbounded<FakeMessage>();
      const sendToThread = server.threads.service.sendToThread;
      server.threads.service.sendToThread = ((input) =>
        sendToThread(input).pipe(
          Effect.tap(() => {
            const sent = server.threads.messages.at(-1)!;
            return sent.createdBy === "agent" ? Queue.offer(notices, sent) : Effect.void;
          }),
        )) as typeof sendToThread;
      yield* server.threads.events.taken(1);
      /** A run the message started ends completed, as upstream commits it. */
      const completed = (message: FakeMessage) =>
        Effect.forEach(server.threads.events.items, ({ queue }) =>
          Queue.offer(queue, {
            type: "run.updated",
            id: `event:run:${message.messageId}`,
            threadId: message.threadId,
            occurredAt: at("2026-11-10T13:00:00.000Z"),
            payload: { status: "completed", userMessageId: message.messageId },
          } as never),
        );
      /** The message's run ends and tells nothing: events are taken in order, and the next notice is of a later one. */
      const untold = Effect.fn(function* (message: FakeMessage) {
        yield* completed(message);
        const { id } = yield* asks.post(thread, { text: "Next" });
        yield* asks.reply(id, (yield* shown(id)).last, said("Go on"));
        yield* completed(server.threads.messages.at(-1)!);
        expect((yield* Queue.take(notices)).header?.line).toContain(`about your ask ${id} `);
      });
      for (const [poster, channel] of [
        [vega, ", to your channel main"],
        [thread, ""],
      ] as const) {
        const { id } = yield* asks.post(poster, { text: "Which crate?" });
        yield* later;
        const { last } = yield* shown(id);
        yield* asks.reply(id, last, said("serde"));
        const answered = server.threads.messages.at(-1)!;
        yield* completed(answered);
        expect(yield* Queue.take(notices)).toMatchObject({
          threadId: answered.threadId,
          text: "The run that received the user's turn on this ask ended with the ask neither answered nor settled, so the user still sees it as being worked on. If the turn needs an answer, call `pult_ask` with its `id` and your answer as `text`; if nothing is left to ask, settle it with `pult_ask_settle`. Pult tells you once per turn of the user's.",
          header: {
            line: `[From Pult, about your ask ${id} "Which crate?"${channel}]`,
            caption: { reply: false, lead: "From Pult, about the ask", open: { row: id } },
          },
          createdBy: "agent",
          creationSource: "server",
        });
        yield* untold(answered);
        // Answered meanwhile, with the user's next turn crossing the answer: it waits on the user.
        yield* later;
        yield* asks.post(poster, { id, text: "Which version?" });
        yield* later;
        yield* asks.reply(id, last, said("Or miniserde"));
        yield* untold(server.threads.messages.at(-1)!);
        yield* later;
        yield* asks.reply(id, (yield* shown(id)).last, said("1.0"));
        const late = server.threads.messages.at(-1)!;
        yield* asks.act(id, { kind: "settle" });
        expect((yield* Queue.take(notices)).text).toBe(
          "The user settled this ask after commenting on it. `pult_ask` with its id reopens it.",
        );
        yield* untold(late);
        yield* later;
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect(
  "a settled ask is kept, read only when asked for, and reopened by a turn at any time",
  () =>
    Effect.gen(function* () {
      const { fs, path, asks, folder, worker, statesRead } = yield* asksAlone();
      const list = (settled: boolean) =>
        Effect.gen(function* () {
          statesRead.length = 0;
          const listed = yield* asks.list({ settled });
          return { ids: listed.map(({ id }) => id), read: statesRead.toSorted() };
        });
      const { id: kept } = yield* asks.post(vega, { text: "Kept" });
      const { id: open } = yield* asks.post(thread, { text: "Open" });
      const { id: closed } = yield* asks.post(thread, { text: "Closed" });
      yield* asks.settleOwn(kept, () => true, undefined);
      yield* asks.settleOwn(closed, () => true, undefined);
      yield* TestClock.adjust(30 * DAY);
      expect(yield* list(false)).toEqual({ ids: [open], read: ["open.ask"] });
      expect(yield* list(true)).toEqual({
        ids: [closed, kept, open].toSorted(),
        read: ["closed.ask", "kept.ask", "open.ask"],
      });
      expect(yield* asks.post(vega, { id: kept, text: "Still?" })).toMatchObject({ id: kept });
      expect((yield* list(false)).ids).toEqual([open, kept]);

      // What is no ask, or one not finished, is left alone; a folder removed by hand is an ask gone.
      yield* fs.makeDirectory(path.join(folder, "unfinished.ask"));
      yield* fs.writeFileString(path.join(folder, "notes.md"), "Not an ask");
      yield* fs.remove(path.join(folder, `${kept}.ask`), { recursive: true });
      expect((yield* list(true)).ids).toEqual([closed, open].toSorted());

      // A thread's asks go with it, folders and all, the settled ones as they are next read.
      worker.shell = { ...worker.shell, archivedAt: at("2026-12-10T13:00:00.000Z") };
      expect((yield* list(true)).ids).toEqual([]);
      expect((yield* fs.readDirectory(folder)).toSorted()).toEqual(["notes.md", "unfinished.ask"]);
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect(
  "an ask from before the folders is there at the start, under its id, its folder a project",
  () =>
    Effect.gen(function* () {
      // Replied to before comments were kept, so no turn of the user's says it waits on its poster.
      const { asks, folder, path, server, shown, later } = yield* asksAlone([
        {
          id: "0123abcd",
          title: "Which crate?",
          poster: thread,
          file: "/gone/list.csv",
          kept: false,
          posted: "2026-11-10T12:00:00.000Z",
          replied: "2026-11-10T12:30:00.000Z",
          snoozedUntil: null,
          settled: null,
        },
      ]);
      const { ask, last } = yield* shown("0123abcd");
      expect(ask).toMatchObject({
        status: "replied",
        replied: null,
        waitingOn: "poster",
        folder: path.join(folder, "0123abcd.ask"),
      });
      yield* later;
      expect(yield* asks.reply("0123abcd", last, said("Still?"))).toMatchObject({
        status: "replied",
        replied: "2026-11-10T13:00:01.000Z",
      });
      expect(server.projects.shells.map((each) => each.workspaceRoot)).toContain(folder);
    }).pipe(Effect.scoped, Effect.provide(services)),
);
