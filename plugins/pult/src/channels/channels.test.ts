import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

// The real loader, bundled list, MCP server and UI, which the plugin itself never imports.
import * as McpHttpServer from "../../../../apps/server/src/mcp/McpHttpServer.ts";
import { bundledPlugins } from "../../../../apps/server/src/plugins/bundled.ts";
import * as ExtensionUi from "../../../../apps/server/src/plugins/ExtensionUi.ts";
import * as PluginLoader from "../../../../apps/server/src/plugins/PluginLoader.ts";
import { EventSinkV2 } from "../../../../apps/server/src/orchestration-v2/EventSink.ts";
import { OrchestrationEventStore } from "../../../../apps/server/src/persistence/OrchestrationEventStore.ts";
import {
  Cause,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  McpInvocationContext,
  McpSchema,
  McpServer,
  Path,
  Queue,
} from "../host.ts";
import * as Conversations from "../conversation/conversation.ts";
import { fakeServer, run } from "../stars/testing.ts";
import * as ChannelSource from "../watchers/sources/channels.ts";
import * as Channels from "./channels.ts";

/** The server's stored events, which the loader reads for `threadEventsAfter`; these tests tell none. */
const layerNoStoredEvents = Layer.mergeAll(
  Layer.succeed(EventSinkV2, {
    latestSequence: () => Effect.succeed(0),
    stream: () => Stream.empty,
  } as unknown as EventSinkV2["Service"]),
  Layer.succeed(OrchestrationEventStore, {
    prunedThroughSequence: Effect.succeed(0),
  } as unknown as OrchestrationEventStore["Service"]),
);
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

it.effect(
  "threads post with pult_channel_post, and the page draws each channel as a row it reads and replies on",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T13:00:00.000Z"));
      const server = yield* fakeServer;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const context = yield* Layer.build(
        PluginLoader.layer(bundledPlugins).pipe(
          Layer.provideMerge(ExtensionUi.layer),
          Layer.provideMerge(layerNoStoredEvents),
          Layer.provideMerge(Layer.mergeAll(server.layer, McpHttpServer.layerInProcessMcpServer)),
        ),
      );
      const mcp = Context.get(context, McpServer.McpServer);
      const post = (thread: string, args: Record<string, unknown>) =>
        mcp.callTool({ name: "pult_channel_post", arguments: args }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scopeOf({ thread })),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.map((result) => {
            const text = result.content[0];
            const body = text?.type === "text" ? JSON.parse(text.text) : undefined;
            return result.isError === true ? { refused: body.code, message: body.message } : body;
          }),
        );

      // The rows as a page follows them (`extensions.subscribeUi`), the last list published.
      const ui = Context.get(context, ExtensionUi.ExtensionUi);
      let published: ReadonlyArray<Record<string, any>> = [];
      const lists = yield* Queue.unbounded<void>();
      yield* Effect.forkScoped(
        Stream.runForEach(ui.published, (list) =>
          Effect.sync(() => {
            if (list.extension !== "pult" || list.slot !== "shelf-row") return;
            published = list.items as typeof published;
            Queue.offerUnsafe(lists, undefined);
          }),
        ),
      );
      /** The channel's row once a list published holds it as `ready` says: the folder's watch reports in real time. */
      const rowWhen = (slug: string, ready: (row: Record<string, any>) => boolean) =>
        Effect.gen(function* () {
          for (;;) {
            const row = published.find((each) => each.key === `channel:${slug}`);
            if (row !== undefined && ready(row)) return row;
            yield* Queue.take(lists);
          }
        });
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

      // A Star of the old form, whose conversation is a thread, and a worker's thread.
      const root = path.join(server.directory, "vega");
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
      server.threads.add(vega.id, "vega-user", { activeRunId: RunId.make("vega-run") }, [
        run("vega-run", "running"),
      ]);
      const repo = yield* server.projects.service.create({
        projectId: ProjectId.make("p-repo"),
        title: "Repo",
        workspaceRoot: `${server.tmp}/repo`,
        createWorkspaceRootIfMissing: true,
      });
      server.threads.add(repo.id, "worker", { activeRunId: RunId.make("worker-run") }, [
        run("worker-run", "running"),
      ]);

      expect(yield* post("worker", { channel: "planning", text: " " })).toEqual({
        refused: "invalid_request",
        message: "`text` is empty: write the message.",
      });
      const worker = yield* post("worker", { channel: "planning", text: "Plan A is up." });
      expect(worker.channel).toBe("planning");
      expect(path.basename(worker.file)).toBe("2026-12-04T130000Z-anton.md");
      yield* TestClock.adjust("1 second");
      const star = yield* post("vega-user", { channel: "planning", text: "Reviewed it." });
      expect(path.basename(star.file)).toMatch(/Z-anton\+vega\.md$/);

      // The format on disk: the head with its title, the conversation's empty head, each message's facts.
      const folder = path.join(server.tmp, ".pult", "channels", "planning.channel");
      expect(yield* fs.readFileString(path.join(folder, "bundle.md"))).toBe(
        '---\ntitle: "planning"\n---\n',
      );
      expect(
        yield* fs.readFileString(path.join(folder, "messages.conversation", "bundle.md")),
      ).toBe("");
      expect(path.dirname(worker.file)).toBe(path.join(folder, "messages.conversation"));
      expect(yield* fs.readFileString(worker.file)).toBe(
        '---\nthread: "worker"\nenvironment: "env-1"\n---\n\nPlan A is up.\n',
      );

      // Unread: on the Channels shelf and in the Inbox, its messages as the ask's page of turns.
      const unread = yield* rowWhen("planning", (row) => row.open.page?.turns.length === 2);
      expect(unread).toMatchObject({
        shelf: "channels",
        inbox: true,
        title: "planning",
        poster: { label: "Vega", icon: "comment-discussion" },
        status: { label: "Unread" },
        actions: [],
      });
      expect(unread.open.page.turns.map((turn: Record<string, unknown>) => turn.author)).toEqual([
        { thread: "worker" },
        { named: "star-mark", star: "vega-id", fallback: { icon: "account", label: "Vega" } },
      ]);
      expect(unread.open.page.seen).toBe("seen");
      const channelsProject = (yield* server.projects.service.listShells()).find(
        (project) => project.workspaceRoot === path.join(server.tmp, ".pult", "channels"),
      );
      expect(unread.open.page.reply.project).toBe(channelsProject?.id);

      // The page's look moves the read mark, never back, and only to one of its turns.
      expect(yield* act("channel:planning", "seen", "/elsewhere.md")).toContain("seen up to");
      expect(yield* act("channel:planning", "seen", star.file)).toBe("done");
      expect(yield* act("channel:planning", "seen", worker.file)).toBe("done");
      const read = yield* rowWhen("planning", (row) => row.inbox === undefined);
      expect(read.status.label).toBe("Read");
      expect(yield* fs.readFileString(path.join(folder, "bundle.md"))).toBe(
        `---\ntitle: "planning"\nread: "${path.basename(star.file)}"\n---\n`,
      );

      // The user's reply is a message of theirs, read at once.
      yield* TestClock.adjust("1 second");
      const sent = yield* ui.send({
        extension: "pult",
        slot: "shelf-row",
        key: "channel:planning",
        last: star.file,
        message: {
          text: "Go ahead.",
          attachments: [],
          model: null,
          runtimeMode: null,
          interactionMode: null,
        },
      });
      expect(sent).toEqual({});
      const replied = yield* rowWhen("planning", (row) => row.open.page.turns.length === 3);
      expect(replied.inbox).toBeUndefined();
      expect(replied.open.page.turns[2].author).toEqual({ user: true });
      expect(yield* fs.readFileString(replied.open.page.turns[2].file)).toBe("Go ahead.\n");

      // A channel with no message, as a Star's creation makes `main`, opens its page and reply box
      // too, and the user's first message is sent against no turn.
      const conversations = yield* Conversations.make();
      const channels = yield* Channels.make(
        path.join(server.tmp, ".pult", "channels"),
        conversations,
      );
      yield* channels.ensure("main");
      const empty = yield* rowWhen("main", () => true);
      expect(empty.open.page).toEqual({
        turns: [],
        seen: "seen",
        reply: { project: channelsProject?.id, placeholder: "Write to main", chips: [] },
      });
      yield* ui.send({
        extension: "pult",
        slot: "shelf-row",
        key: "channel:main",
        last: "",
        message: {
          text: "Hello.",
          attachments: [],
          model: null,
          runtimeMode: null,
          interactionMode: null,
        },
      });
      const first = yield* rowWhen("main", (row) => row.open.page.turns.length === 1);
      expect(first.inbox).toBeUndefined();
      expect(first.open.page.turns[0].author).toEqual({ user: true });

      // A message any other writer leaves is drawn as it lands, unread.
      yield* fs.writeFileString(
        path.join(folder, "messages.conversation", "2026-12-04T130010Z-somebody.md"),
        "From outside.\n",
      );
      const outside = yield* rowWhen("planning", (row) => row.open.page.turns.length === 4);
      expect(outside).toMatchObject({ inbox: true, poster: { label: "somebody" } });
      expect(outside.open.page.turns[3].author).toEqual({ label: "somebody", icon: "account" });

      // Every post, the tool's, the page's and another writer's, is a `channels.posted` event.
      const source = yield* ChannelSource.make("pult@env-1", channels, conversations.text);
      const told = yield* Stream.runCollect(
        source
          .subscribe({
            star: {} as never,
            directory: "/nowhere",
            filter: { channel: "planning" },
            cursor: "none",
          })
          .pipe(Stream.take(4)),
      );
      expect(
        told.map((each) =>
          "data" in each ? [each.type, (each.data as { author: string }).author] : each,
        ),
      ).toEqual([
        ["pult.channels.posted", "anton"],
        ["pult.channels.posted", "anton+vega"],
        ["pult.channels.posted", "anton"],
        ["pult.channels.posted", "somebody"],
      ]);

      // A message dated ahead, a clock's that runs fast, pushes no later post's name after it.
      yield* fs.writeFileString(
        path.join(folder, "messages.conversation", "2099-01-01T000000Z-somebody.md"),
        "From the future.\n",
      );
      const after = yield* post("worker", { channel: "planning", text: "Still now." });
      expect(path.basename(after.file)).toBe("2026-12-04T130011Z-anton.md");

      // An outside client is not offered the tool at all.
      const refused = yield* Effect.exit(
        mcp
          .callTool({ name: "pult_channel_post", arguments: { channel: "x", text: "y" } })
          .pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              scopeOf({ client: "full-access" }),
            ),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          ),
      );
      expect(Exit.isFailure(refused) && Cause.pretty(refused.cause)).toContain("not found");
    }).pipe(
      Effect.scoped,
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
