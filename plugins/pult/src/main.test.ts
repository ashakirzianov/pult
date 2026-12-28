import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  type AuthEnvironmentScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as ConfigProvider from "effect/ConfigProvider";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as TestClock from "effect/testing/TestClock";

// The real runtime, loader, bundled list and routes, which the plugin itself never imports.
import * as AnalyticsService from "../../../apps/server/src/telemetry/AnalyticsService.ts";
import * as CheckpointStore from "../../../apps/server/src/checkpointing/CheckpointStore.ts";
import * as DesktopAppUpdate from "../../../apps/server/src/desktopUpdate/DesktopAppUpdate.ts";
import * as DesktopTelemetryReceiver from "../../../apps/server/src/resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as DeviceService from "../../../apps/server/src/device/DeviceService.ts";
import * as DocumentText from "../../../apps/server/src/provider/DocumentText.ts";
import * as ManagedEndpoint from "../../../apps/server/src/cloud/ManagedEndpointRuntime.ts";
import * as GitVcsDriver from "../../../apps/server/src/vcs/GitVcsDriver.ts";
import * as GitWorkflow from "../../../apps/server/src/git/GitWorkflowService.ts";
import * as HostPowerMonitor from "../../../apps/server/src/background/HostPowerMonitor.ts";
import * as ManagedPolicy from "../../../apps/server/src/policy/ManagedPolicy.ts";
import * as McpSessions from "../../../apps/server/src/mcp/McpSessionRegistry.testkit.ts";
import * as ModelManifest from "../../../apps/server/src/provider/ModelManifest.ts";
import * as PreviewManager from "../../../apps/server/src/preview/Manager.ts";
import * as PortScanner from "../../../apps/server/src/preview/PortScanner.ts";
import * as ProjectCloneTracker from "../../../apps/server/src/project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../../../apps/server/src/project/ProjectEnrichmentService.ts";
import * as ProjectSetupScriptRunner from "../../../apps/server/src/project/ProjectSetupScriptRunner.ts";
import * as ProjectStore from "../../../apps/server/src/orchestration-v2/ProjectStore.ts";
import * as ProviderInstanceRegistry from "../../../apps/server/src/provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../../apps/server/src/provider/ProviderRegistry.ts";
import * as SecretResolver from "../../../apps/server/src/secrets/SecretResolver.ts";
import * as ServerSecretStore from "../../../apps/server/src/auth/ServerSecretStore.ts";
import * as SourceControlProviderRegistry from "../../../apps/server/src/sourceControl/SourceControlProviderRegistry.ts";
import * as TaskFolders from "../../../apps/server/src/workspace/TaskFolders.ts";
import * as TerminalManager from "../../../apps/server/src/terminal/Manager.ts";
import * as TextGeneration from "../../../apps/server/src/textGeneration/TextGeneration.ts";
import * as VcsStatusBroadcaster from "../../../apps/server/src/vcs/VcsStatusBroadcaster.ts";
import * as WorkflowForge from "../../../apps/server/src/workflows/WorkflowForge.ts";
import * as WorkspacePaths from "../../../apps/server/src/workspace/WorkspacePaths.ts";
import * as WorktreeSetupTracker from "../../../apps/server/src/project/WorktreeSetupTracker.ts";
import * as VcsDriverRegistry from "../../../apps/server/src/vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../../apps/server/src/vcs/VcsProcess.ts";
import * as McpProviderSessions from "../../../packages/provider-core/src/server/McpProviderSessions.ts";
import * as RuntimeLayer from "../../../apps/server/src/orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../../../apps/server/src/persistence/Sqlite.ts";
import * as ServerSettings from "../../../apps/server/src/serverSettings.ts";
import * as ServerActivation from "../../../apps/server/src/serverActivation.ts";
import * as EnvironmentAuth from "../../../apps/server/src/auth/EnvironmentAuth.ts";
import * as McpHttpServer from "../../../apps/server/src/mcp/McpHttpServer.ts";
import { bundledPlugins } from "../../../apps/server/src/plugins/bundled.ts";
import * as PluginsHttp from "../../../apps/server/src/plugins/http.ts";
import * as PluginLoader from "../../../apps/server/src/plugins/PluginLoader.ts";
import * as ExtensionUi from "../../../apps/server/src/plugins/ExtensionUi.ts";
import { EventSinkV2 } from "../../../apps/server/src/orchestration-v2/EventSink.ts";
import { OrchestrationEventStore } from "../../../apps/server/src/persistence/OrchestrationEventStore.ts";
import * as Stream from "effect/Stream";
import {
  Cause,
  Context,
  DateTime,
  Effect,
  Exit,
  FileSystem,
  HostProcess,
  HttpServerRequest,
  Layer,
  McpInvocationContext,
  McpSchema,
  McpServer,
  Path,
  ServerConfig,
  ServerEnvironment,
  ServerRuntimeStartup,
  UsageLimitSources,
  WorkspaceEntries,
} from "./host.ts";
import * as Stars from "./stars/stars.ts";
import { at, fakeServer, run } from "./stars/testing.ts";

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
/** A server's environment, not the process's: an agent's shell carries its desktop app's. */
const serverEnv = (env: Record<string, string>) =>
  ConfigProvider.layer(ConfigProvider.fromEnv({ env }));
const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, serverEnv({}));

const SESSIONS: Record<string, ReadonlyArray<AuthEnvironmentScope>> = {
  "Bearer reader": [AuthOrchestrationReadScope],
  "Bearer writer": [AuthOrchestrationReadScope, AuthAccessWriteScope],
};

// A page's session holds both scopes; an agent's MCP session never holds the write one.
const environmentAuth = {
  authenticateHttpRequest: (request: HttpServerRequest.HttpServerRequest) => {
    const scopes = SESSIONS[request.headers.authorization ?? ""];
    return scopes === undefined
      ? Effect.fail(new EnvironmentAuth.ServerAuthInvalidCredentialError({ diagnostic: "unknown" }))
      : Effect.succeed({
          sessionId: AuthSessionId.make("session-1"),
          subject: "test",
          method: "bearer-access-token" as const,
          scopes,
        });
  },
} as unknown as EnvironmentAuth.EnvironmentAuth["Service"];

it.effect("the plugin activates over the production orchestration services", () =>
  Effect.gen(function* () {
    const server = yield* fakeServer;
    // Fake orchestration services must not mask missing exports from the runtime.
    const platform = Layer.effectContext(
      Layer.build(server.layer).pipe(
        Effect.map(
          Context.pick(
            ServerConfig.ServerConfig,
            ServerEnvironment.ServerEnvironment,
            ServerRuntimeStartup.ServerRuntimeStartup,
            WorkspaceEntries.WorkspaceEntries,
            // Not the runtime's: the server provides them beside it, as it does the platform.
            ProviderRegistry.ProviderRegistry,
            UsageLimitSources.UsageLimitSources,
          ),
        ),
      ),
    );
    const runtime = RuntimeLayer.layerProduction.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(AnalyticsService.AnalyticsService)({}),
          Layer.mock(CheckpointStore.CheckpointStore)({}),
          Layer.mock(DeviceService.DeviceService)({}),
          Layer.mock(DocumentText.DocumentText)({}),
          Layer.mock(ManagedEndpoint.CloudManagedEndpointRuntime)({}),
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          Layer.mock(GitWorkflow.GitWorkflowService)({}),
          FetchHttpClient.layer,
          ManagedPolicy.layerTest(),
          McpSessions.layer,
          McpProviderSessions.layer,
          Layer.mock(ModelManifest.ModelManifest)({}),
          Layer.mock(PreviewManager.PreviewManager)({}),
          Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
          Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({}),
          Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
          ProjectStore.layer,
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
          Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          SecretResolver.layer,
          ServerSecretStore.layer,
          Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
            resolveLink: () => Effect.die("unused source control link"),
          }),
          Layer.mock(TaskFolders.TaskFolders)({}),
          Layer.mock(TerminalManager.TerminalManager)({}),
          Layer.mock(TextGeneration.TextGeneration)({}),
          Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
          Layer.mock(WorkflowForge.WorkflowForge)({
            issues: {} as never,
            pullRequests: {} as never,
          }),
          WorkspacePaths.layer,
          Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
        ),
      ),
      Layer.provide(SqlitePersistence.layerMemory),
      // Merged out, as the server merges its settings out beside the runtime.
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provide(platform),
    );
    const context = yield* Layer.build(runtime);
    // Detection runs no process here.
    const vcs = yield* Layer.build(
      VcsDriverRegistry.layer.pipe(Layer.provide(Layer.mock(VcsProcess.VcsProcess)({}))),
    );
    const loaderContext = yield* Layer.build(
      PluginLoader.layer(bundledPlugins).pipe(
        Layer.provideMerge(ExtensionUi.layer),
        Layer.provideMerge(layerNoStoredEvents),
        Layer.provide(Layer.succeedContext(context)),
        Layer.provide(
          Layer.mergeAll(
            platform,
            McpServer.McpServer.layer,
            // Not the runtime's either: the server's source control layers sit beside it.
            Layer.succeedContext(vcs),
            // Provided around the whole server, for the monore kind's CLI; none runs here.
            Layer.mock(VcsProcess.VcsProcess)({}),
            Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
            // Nor its preview layers, which the settle reactions ask for.
            Layer.mock(PreviewManager.PreviewManager)({}),
            Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
            // Nor its desktop layers, which install-at-rest asks for: one receiver under both, as the server has it.
            Layer.merge(HostPowerMonitor.layer, DesktopAppUpdate.layer).pipe(
              Layer.provideMerge(DesktopTelemetryReceiver.layer),
              Layer.provide(Layer.succeedContext(context)),
              Layer.provide(platform),
            ),
          ),
        ),
      ),
    );
    const loader = Context.get(loaderContext, PluginLoader.PluginLoader);
    expect(yield* loader.list).toContainEqual(
      expect.objectContaining({ name: "pult", status: "loaded", error: undefined }),
    );
    // Its activation registered the monore kind; `get` fails for a kind with no driver.
    yield* Context.get(vcs, VcsDriverRegistry.VcsDriverRegistry).get("monore");
  }).pipe(
    Effect.scoped,
    Effect.provideService(ServerActivation.ServerActivation, Effect.never),
    // Install-at-rest on, so the services it asks for are resolved here whatever the shell carries.
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        serverEnv({ T3CODE_DESKTOP_INSTALL_UPDATES_AT_REST: "true" }),
      ),
    ),
  ),
);

it.effect("the server activates the plugin, which lists stars in about and serves the Stars", () =>
  Effect.gen(function* () {
    const server = yield* fakeServer;
    const loader = Context.get(
      yield* Layer.build(
        PluginLoader.layer(bundledPlugins).pipe(
          Layer.provideMerge(ExtensionUi.layer),
          Layer.provideMerge(layerNoStoredEvents),
          Layer.provide(Layer.mergeAll(server.layer, McpServer.McpServer.layer)),
        ),
      ).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
      PluginLoader.PluginLoader,
    );
    const [status] = (yield* loader.list).filter((plugin) => plugin.name === "pult");
    expect(status).toMatchObject({ kind: "bundled", status: "loaded", error: undefined });

    const web = HttpRouter.toWebHandler(
      PluginsHttp.layerRoutes(loader).pipe(
        Layer.provideMerge(Layer.succeed(EnvironmentAuth.EnvironmentAuth, environmentAuth)),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
    const send = (method: string, path: string, session: "reader" | "writer", body?: unknown) =>
      Effect.promise(async () => {
        const response = await web.handler(
          new Request(`http://127.0.0.1/api/plugins/pult${path}`, {
            method,
            headers: { authorization: `Bearer ${session}`, "content-type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        );
        const text = await response.text();
        return { status: response.status, body: text === "" ? undefined : JSON.parse(text) };
      });

    expect(yield* send("GET", "/about", "reader")).toEqual({
      status: 200,
      body: {
        features: [
          "stars",
          "star-messages",
          "star-sleep-request",
          "star-sleep",
          "star-channel-sleep",
          "star-channel-models",
          "star-channel-history",
          "star-channel-settings",
          "usage-limits",
          "monore-kept",
          "thread-drafts",
          "star-schedules",
        ],
      },
    });

    expect(yield* send("GET", "/stars", "reader")).toEqual({
      status: 200,
      body: { directory: server.directory, hidden: [], stars: [] },
    });

    // The write routes need the scope an agent's session never holds.
    for (const [method, path] of [
      ["POST", "/stars"],
      ["POST", "/stars/upkeep"],
      ["POST", "/stars/any"],
    ] as const)
      expect((yield* send(method, path, "reader", {})).status).toBe(403);

    // An old Star, made by hand as creation no longer makes one, over the same fake server.
    const star = yield* server.oldStar(yield* Stars.make.pipe(Effect.provide(server.layer)));
    expect(star.root).toBe((yield* Path.Path).join(server.directory, "star"));
    // Answered under ifNone, with nothing made.
    const answered = yield* send("POST", "/stars", "writer", { ifNone: true });
    expect([answered.status, answered.body.id]).toEqual([200, star.id]);

    const view = yield* send("GET", "/stars", "reader");
    expect(view.body).toMatchObject({
      hidden: [star.projectId],
      stars: [
        {
          id: star.id,
          defaultChannel: "main",
          instructions: `${star.root}/instructions.md`,
          channels: [],
          conversations: [],
        },
      ],
    });
    expect(view.body.stars[0].asleepSince).toBe(view.body.stars[0].created);
    expect(view.body.stars[0].schedules).toEqual([]);

    // Each Star carries its schedules, read as the page asks; a server under schedules-off fires none.
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${star.root}/.pult/schedules`, { recursive: true });
    yield* fs.writeFileString(
      `${star.root}/.pult/schedules/standup.md`,
      '---\ntimezone: UTC\ntime: "09:00"\ndays: [mon, tue, wed, thu, fri]\n---\nStandup.\n',
    );
    // A schedule's runs land in its `to`, else the Star's default channel.
    yield* fs.writeFileString(
      `${star.root}/.pult/schedules/ci.md`,
      '---\ntimezone: UTC\ntime: "10:00"\nto: work\n---\nCI.\n',
    );
    expect((yield* send("GET", "/stars", "reader")).body.stars[0].schedules).toMatchObject([
      { name: "ci", channel: "work" },
      {
        name: "standup",
        channel: "main",
        path: `${star.root}/.pult/schedules/standup.md`,
        rule: "weekdays 09:00",
        timezone: "UTC",
        spent: false,
        problem: null,
        last: null,
      },
    ]);
    const { stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(server.layer));
    yield* fs.makeDirectory(`${stateDir}/plugins/pult`, { recursive: true });
    yield* fs.writeFileString(`${stateDir}/plugins/pult/schedules-off`, "");
    expect((yield* send("GET", "/about", "reader")).body.features).not.toContain("star-schedules");

    expect(yield* send("POST", `/stars/${star.id}`, "writer", { name: "Vega" })).toMatchObject({
      status: 200,
      body: { id: star.id, name: "Vega" },
    });
    expect(yield* send("POST", "/stars/nobody", "writer", { name: "Vega" })).toMatchObject({
      status: 404,
    });
    expect((yield* send("POST", `/stars/${star.id}`, "writer", { name: 7 })).status).toBe(400);

    // Refresh Context needs the write scope, and refuses a channel asleep already, the default's where the body names none.
    expect((yield* send("POST", `/stars/${star.id}/sleep`, "reader", {})).status).toBe(403);
    expect((yield* send("POST", `/stars/${star.id}/sleep`, "writer", {})).status).toBe(409);
    for (const body of [undefined, { channel: "work" }])
      expect((yield* send("POST", `/stars/${star.id}/sleep`, "writer", body)).status).toBe(409);
    for (const body of [[], { channel: "Not A Slug" }])
      expect((yield* send("POST", `/stars/${star.id}/sleep`, "writer", body)).status).toBe(400);
    expect((yield* send("POST", "/stars/nobody/sleep", "writer", {})).status).toBe(404);

    // The model the page wakes a channel at itself, the default where it names none: the Star's choice at the page's mode, none without a file.
    const wake = { runtimeMode: "full-access" };
    expect((yield* send("POST", `/stars/${star.id}/model`, "reader", wake)).status).toBe(403);
    expect((yield* send("POST", `/stars/${star.id}/model`, "writer", {})).status).toBe(400);
    expect(
      (yield* send("POST", `/stars/${star.id}/model`, "writer", { ...wake, channel: "Not A Slug" }))
        .status,
    ).toBe(400);
    expect((yield* send("POST", "/stars/nobody/model", "writer", wake)).status).toBe(404);
    expect(yield* send("POST", `/stars/${star.id}/model`, "writer", wake)).toEqual({
      status: 200,
      body: { model: null },
    });

    // A transcript the folder holds, parsed; an unknown one or an unknown Star is a 404.
    const name = "2026-11-10T12-00-00Z-thread-1.md";
    const file = `${star.root}/.pult/channels/main/conversations/env-1/${name}`;
    yield* fs.makeDirectory(`${star.root}/.pult/channels/main/conversations/env-1`, {
      recursive: true,
    });
    yield* fs.writeFileString(
      file,
      '---\nthread: "thread-1"\nstarted: "a"\nended: "b"\nenvironment: "MacBook"\ntitle: "t"\nturns: 1\n---\n\n### User · 2026-11-10T12:00:00Z\n\nHello\n\n### Star · 2026-11-10T12:00:05Z · messageId="m-1"\n\nHi\n',
    );
    expect(yield* send("GET", `/stars/${star.id}/conversations/${name}`, "reader")).toEqual({
      status: 200,
      body: {
        threadId: "thread-1",
        started: "a",
        ended: "b",
        environment: "MacBook",
        title: "t",
        partial: false,
        entries: [
          { kind: "user", at: "2026-11-10T12:00:00Z", text: "Hello" },
          { kind: "star", at: "2026-11-10T12:00:05Z", text: "Hi", messageId: "m-1" },
        ],
      },
    });
    // A file written before headings named their message reads by name as well, its reply named by none.
    const legacy = "2026-11-09T12-00-00Z-thread-0.md";
    yield* fs.writeFileString(
      `${star.root}/.pult/channels/main/conversations/env-1/${legacy}`,
      '---\nthread: "thread-0"\nstarted: "a"\nended: "b"\nenvironment: "MacBook"\ntitle: "t"\nturns: 0\n---\n\n### Star · 2026-11-09T12:00:05Z\n\nOld\n',
    );
    expect(
      (yield* send("GET", `/stars/${star.id}/conversations/${legacy}`, "reader")).body,
    ).toMatchObject({ entries: [{ kind: "star", at: "2026-11-09T12:00:05Z", text: "Old" }] });
    expect(
      (yield* send("GET", `/stars/${star.id}/conversations/${legacy}`, "reader")).body.entries[0],
    ).not.toHaveProperty("messageId");
    expect((yield* send("GET", `/stars/${star.id}/conversations/notes.md`, "reader")).status).toBe(
      404,
    );
    expect((yield* send("GET", `/stars/nobody/conversations/${name}`, "reader")).status).toBe(404);

    // By its thread: the file whose front matter names it, unopened before, with its name; a
    // name's lossy segment alone, another channel's file or none is a 404, two files a 500.
    const folder = `${star.root}/.pult/channels/main/conversations/env-1`;
    const write = (file: string, thread: string) =>
      fs.writeFileString(
        file,
        `---\nthread: ${JSON.stringify(thread)}\nstarted: "a"\nended: "b"\nenvironment: "MacBook"\ntitle: "t"\nturns: 0\n---\n`,
      );
    const byThread = (thread: string) =>
      send(
        "GET",
        `/stars/${star.id}/conversations/by-thread?threadId=${encodeURIComponent(thread)}`,
        "reader",
      );
    yield* write(`${folder}/2026-11-11T09-00-00Z-thread_2.md`, "thread:2");
    expect(yield* byThread("thread:2")).toMatchObject({
      status: 200,
      body: { name: "2026-11-11T09-00-00Z-thread_2.md", threadId: "thread:2", entries: [] },
    });
    expect((yield* byThread("thread-1")).body).toMatchObject({
      name,
      entries: [{ text: "Hello" }, { text: "Hi", messageId: "m-1" }],
    });
    expect((yield* byThread("thread_2")).status).toBe(404);
    yield* fs.makeDirectory(`${star.root}/.pult/channels/work/conversations/env-1`, {
      recursive: true,
    });
    yield* write(
      `${star.root}/.pult/channels/work/conversations/env-1/2026-11-11T10-00-00Z-thread-3.md`,
      "thread-3",
    );
    const workName = "2026-11-11T10-00-00Z-thread-3.md";
    // A channel's names are its own route's, read as its tab's fold mounts; `GET /stars` walks no channel folder.
    const channelNames = (slug: string) =>
      Effect.map(
        send("GET", `/stars/${star.id}/channels/${slug}/conversations`, "reader"),
        (answer) => answer.body,
      );
    expect((yield* send("GET", "/stars", "reader")).body.stars[0].histories).toBeUndefined();
    expect(yield* channelNames("work")).toEqual({ names: [workName] });
    expect(yield* channelNames("quiet")).toEqual({ names: [] });
    expect(
      (yield* send("GET", `/stars/${star.id}/channels/work/conversations/${workName}`, "reader"))
        .body.threadId,
    ).toBe("thread-3");
    const outside = yield* fs.makeTempDirectoryScoped();
    const outsideFolder = `${outside}/conversations/env-1`;
    yield* fs.makeDirectory(outsideFolder, { recursive: true });
    yield* write(`${outsideFolder}/${name}`, "outside");
    yield* fs.symlink(outside, `${star.root}/.pult/channels/linked`);
    // A channel folder linked out of the Star's lists nothing, as its transcripts read nothing.
    expect(yield* channelNames("linked")).toEqual({ names: [] });
    yield* fs.symlink(
      `${outsideFolder}/${name}`,
      `${star.root}/.pult/channels/work/conversations/env-1/${name}`,
    );
    for (const slug of ["linked", "work"]) {
      expect(
        (yield* send("GET", `/stars/${star.id}/channels/${slug}/conversations/${name}`, "reader"))
          .status,
      ).toBe(404);
    }
    expect((yield* byThread("thread-3")).status).toBe(404);
    expect((yield* byThread("thread-4")).status).toBe(404);
    expect((yield* send("GET", `/stars/${star.id}/conversations/by-thread`, "reader")).status).toBe(
      400,
    );
    yield* write(`${folder}/2026-11-12T09-00-00Z-thread_2.md`, "thread:2");
    expect((yield* byThread("thread:2")).status).toBe(500);

    // A channel's settings, as its shelf reads and writes them: the model a fresh conversation takes and the file of its key, when it rotates and which file says.
    const settings = (slug: string, body?: unknown) =>
      Effect.map(
        send(
          body === undefined ? "GET" : "POST",
          `/stars/${star.id}/channels/${slug}/settings`,
          "writer",
          body,
        ),
        (answer) => answer.body,
      );
    const settingsOf = (slug: string) =>
      fs
        .readFileString(`${star.root}/.pult/channels/${slug}/settings.yaml`)
        .pipe(Effect.orElseSucceed(() => undefined));
    server.limits.providers = [
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        enabled: true,
        installed: true,
        version: "test",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-11-10T12:00:00.000Z",
        models: [
          {
            slug: "gpt-6.2-sol",
            name: "Sol",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Effort",
                  type: "select",
                  options: [
                    { id: "low", label: "Low", isDefault: true },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          },
        ],
        slashCommands: [],
        skills: [],
      } as unknown as ServerProvider,
    ];
    // No file and no shared one: the channel's last conversation's model, Pult's default rotation, asleep since it settled.
    server.threads.add(ProjectId.make(star.projectId), "work-1", {
      tags: ["pult:channel:work"],
      createdAt: at("2026-11-10T10:00:00.000Z"),
      settledOverride: "settled",
      settledAt: at("2026-11-10T11:00:00.000Z"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1" },
    });
    expect(yield* settings("work")).toEqual({
      model: { instanceId: "codex", model: "gpt-6.1" },
      modelFrom: "conversation",
      rotateOnContext: 250_000,
      rotateFrom: "default",
      asleepSince: "2026-11-10T11:00:00.000Z",
      problems: [],
    });
    // Every channel's file names the model and a rotation Pult cannot read; the default channel's own `never` wins, the problem still told.
    yield* fs.writeFileString(
      `${star.root}/.pult/channels/settings.yaml`,
      "provider: codex\nmodel: gpt-6.2-sol\nrotate-on-context: 300\n",
    );
    expect(yield* settings("main")).toMatchObject({
      model: { instanceId: "codex", model: "gpt-6.2-sol" },
      modelFrom: "shared",
      rotateOnContext: "never",
      rotateFrom: "channel",
      asleepSince: null,
      problems: [expect.stringContaining('"300"')],
    });
    expect((yield* settings("main")).problems).toHaveLength(1);
    // A model written to a channel with no file makes its file, the model's default effort no line.
    expect(
      yield* settings("scout", {
        model: {
          instanceId: "codex",
          model: "gpt-6.2-sol",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      }),
    ).toMatchObject({
      model: { model: "gpt-6.2-sol", options: [{ id: "reasoningEffort", value: "high" }] },
      modelFrom: "channel",
      rotateFrom: "shared",
    });
    expect(yield* settingsOf("scout")).toBe("provider: codex\nmodel: gpt-6.2-sol\neffort: high\n");
    yield* settings("scout", {
      model: {
        instanceId: "codex",
        model: "gpt-6.2-sol",
        options: [{ id: "reasoningEffort", value: "low" }],
      },
      rotateOnContext: 400_000,
    });
    expect(yield* settingsOf("scout")).toBe(
      "provider: codex\nmodel: gpt-6.2-sol\nrotate-on-context: 400k\n",
    );
    // A key removed keeps the file's other lines and comments; a file left empty is removed.
    yield* fs.writeFileString(
      `${star.root}/.pult/channels/work/settings.yaml`,
      "# Kept by hand.\nrotate-on-context: 400k\nmodel: gpt-6.2-sol\n",
    );
    expect(yield* settings("work", { rotateOnContext: null })).toMatchObject({
      modelFrom: "channel",
      rotateOnContext: 250_000,
      rotateFrom: "shared",
    });
    expect(yield* settingsOf("work")).toBe("# Kept by hand.\nmodel: gpt-6.2-sol\n");
    expect(yield* settings("scout", { model: null, rotateOnContext: null })).toMatchObject({
      modelFrom: "shared",
    });
    expect(yield* settingsOf("scout")).toBeUndefined();
    // A body it cannot decode is a 400, an unknown Star a 404, and writing needs the write scope.
    for (const body of [
      [],
      { model: 7 },
      { model: { instanceId: "codex", model: "gpt-6.2-sol\nrotate-on-context: never" } },
      { rotateOnContext: 300 },
      { rotateOnContext: "250k" },
    ])
      expect(
        (yield* send("POST", `/stars/${star.id}/channels/work/settings`, "writer", body)).status,
      ).toBe(400);
    // A channel folder linked out of the Star's is written through by no one.
    expect(
      (yield* send("POST", `/stars/${star.id}/channels/linked/settings`, "writer", {
        rotateOnContext: "never",
      })).status,
    ).toBe(500);
    expect(yield* fs.exists(`${outside}/settings.yaml`)).toBe(false);
    expect((yield* send("GET", "/stars/nobody/channels/work/settings", "reader")).status).toBe(404);
    expect((yield* send("POST", "/stars/nobody/channels/work/settings", "writer", {})).status).toBe(
      404,
    );
    expect(
      (yield* send("POST", `/stars/${star.id}/channels/work/settings`, "reader", {})).status,
    ).toBe(403);
    expect((yield* send("POST", "/stars/upkeep", "writer")).body.stars).toHaveLength(1);

    // Created, a Star is a bundle from the template, and the channel `main` is made beside the asks.
    const path = yield* Path.Path;
    const main = path.join(path.dirname(server.directory), "channels", "main.channel");
    expect(yield* fs.exists(main)).toBe(false);
    const bundle = yield* send("POST", "/stars", "writer", { name: "Lyra" });
    expect(bundle.body).toMatchObject({
      name: "Lyra",
      form: "bundle",
      root: path.join(path.dirname(server.directory), "lyra.star"),
    });
    expect(yield* fs.exists(path.join(main, "bundle.md"))).toBe(true);
    expect((yield* send("POST", "/stars", "writer", { name: 7 })).status).toBe(400);
  }).pipe(Effect.scoped, Effect.provide(services)),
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
  caller: { readonly thread: string } | { readonly client: "read-only" | "full-access" },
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
  "a thread messages a Star with pult_star_message, through the server's access checks",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
      const server = yield* fakeServer;
      const context = yield* Layer.build(
        PluginLoader.layer(bundledPlugins).pipe(
          Layer.provideMerge(ExtensionUi.layer),
          Layer.provideMerge(layerNoStoredEvents),
          Layer.provideMerge(Layer.mergeAll(server.layer, McpHttpServer.layerInProcessMcpServer)),
        ),
      );
      const [status] = (yield* Context.get(context, PluginLoader.PluginLoader).list).filter(
        (plugin) => plugin.name === "pult",
      );
      expect(status).toMatchObject({ status: "loaded", error: undefined });
      const mcp = Context.get(context, McpServer.McpServer);
      const call = (
        scope: McpInvocationContext.McpInvocationScope,
        args: Record<string, unknown>,
      ) =>
        mcp.callTool({ name: "pult_star_message", arguments: args }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.map((result) => {
            const text = result.content[0];
            return {
              isError: result.isError === true,
              body: text?.type === "text" ? JSON.parse(text.text) : undefined,
            };
          }),
        );

      // The Star, asleep since its first conversation ended; a worker in a repository's project, mid-run.
      const created = yield* server.projects.service.create({
        projectId: ProjectId.make("p-repo"),
        title: "Repo",
        workspaceRoot: `${server.tmp}/repo`,
        createWorkspaceRootIfMissing: true,
      });
      // A title's line break goes into a header as a space: a header is one line.
      const worker = server.threads.add(created.id, "worker", {
        title: "Worker\n of it",
        runtimeMode: "full-access",
        activeRunId: RunId.make("worker-run"),
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = path.join(server.directory, "star");
      yield* fs.makeDirectory(path.join(root, ".pult"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, ".pult/star.yaml"),
        'id: "vega-id"\nname: "Vega"\ntint: "amber"\ncreated: "2026-11-10T09:00:00.000Z"\n',
      );
      const starProject = yield* server.projects.service.create({
        projectId: ProjectId.make("p-star"),
        title: "Vega",
        workspaceRoot: root,
      });
      const own = server.threads.add(starProject.id, "star-thread", {
        createdAt: at("2026-11-10T11:00:00.000Z"),
        settledOverride: "settled",
        settledAt: at("2026-11-10T12:00:00.000Z"),
        runtimeMode: "auto",
        activeRunId: RunId.make("star-run"),
      });

      expect(
        yield* call(scopeOf({ thread: "worker" }), { star: "vega-id", message: "Done." }),
      ).toEqual({
        isError: false,
        body: {
          star: { id: "vega-id", name: "Vega" },
          outcome: "launched",
          threadId: "launched-1",
          link: expect.stringContaining("launched-1"),
        },
      });
      // Naming no channel, from no child of the Star's: the default channel, `main` for a record without the line.
      expect(server.threads.byId(ThreadId.make("launched-1"))?.shell.tags).toEqual([
        "pult:channel:main",
      ]);
      expect(server.threads.messages[0]).toMatchObject({
        text: "Done.",
        header: {
          extension: "pult",
          line: '[From thread worker "Worker of it" in project "Repo", to your channel main]',
          caption: {
            reply: false,
            lead: "From",
            name: "Worker of it",
            open: { thread: "worker" },
            note: null,
          },
        },
        senderThreadId: "worker",
        creationSource: "mcp",
        // The wrapper's limits, the caller's own modes.
        limit: { runtimeMode: "full-access", interactionMode: "default" },
      });
      // The same request again delivers nothing new.
      const again = { star: "vega-id", message: "Done.", clientRequestId: "r1" };
      expect((yield* call(scopeOf({ thread: "worker" }), again)).body.outcome).toBe("queued");
      expect((yield* call(scopeOf({ thread: "worker" }), again)).body).toMatchObject({
        outcome: "replayed",
        threadId: null,
      });

      const refusal = (
        scope: McpInvocationContext.McpInvocationScope,
        args: Record<string, unknown>,
      ) => Effect.map(call(scope, args), ({ isError, body }) => (isError ? body.code : undefined));
      const unknown = yield* call(scopeOf({ thread: "worker" }), { star: "nobody", message: "x" });
      expect(unknown).toMatchObject({ isError: true, body: { code: "invalid_request" } });
      expect(unknown.body.message).toContain('"Vega" (vega-id)');
      // The Star's conversation in its default channel hands something to work.
      own.shell = { ...own.shell, settledOverride: null, settledAt: null };
      const toWork = { star: "vega-id", message: "Build it.", channel: "work" };
      expect((yield* call(scopeOf({ thread: "star-thread" }), toWork)).body).toMatchObject({
        outcome: "launched",
        threadId: "launched-2",
      });
      expect(server.threads.messages.at(-1)).toMatchObject({
        threadId: "launched-2",
        text: "Build it.",
        // The Star's own name and the channel it hands from: its conversation opens nothing.
        header: {
          line: "[From your channel main, to your channel work]",
          caption: { lead: "From", name: "Vega", open: null, note: "main" },
        },
        senderThreadId: "star-thread",
      });
      // Its work conversation messaging its own channel is refused nothing: it queues itself a turn.
      const workThread = server.threads.byId(ThreadId.make("launched-2"))!;
      expect(workThread.shell.tags).toEqual(["pult:channel:work"]);
      workThread.shell = { ...workThread.shell, activeRunId: RunId.make("work-run") };
      const later = { star: "vega-id", message: "Later.", channel: "work" };
      expect(yield* call(scopeOf({ thread: "launched-2" }), later)).toMatchObject({
        isError: false,
        body: { outcome: "queued", threadId: "launched-2" },
      });
      expect(server.threads.messages.at(-1)).toMatchObject({
        text: "Later.",
        header: { line: "[From your channel work, to your channel work]" },
      });
      // A client outside a thread, a read-only client.
      expect(
        yield* refusal(scopeOf({ client: "full-access" }), { star: "vega-id", message: "x" }),
      ).toBe("thread_credential_required");
      expect(
        yield* refusal(scopeOf({ client: "read-only" }), { star: "vega-id", message: "x" }),
      ).toBe("capability_denied");
      // A thread a link paired below full access started; one paired with full access is not fenced.
      const linked = server.threads.add(created.id, "linked", {
        runtimeMode: "full-access",
        activeRunId: RunId.make("linked-run"),
        linkOrigin: { sessionId: "link-1", label: "Laptop", access: "read-only" },
      });
      expect(
        yield* call(scopeOf({ thread: linked.shell.id }), { star: "vega-id", message: "x" }),
      ).toMatchObject({
        isError: true,
        body: { code: "capability_denied", message: expect.stringContaining("message a Star") },
      });
      linked.shell = {
        ...linked.shell,
        linkOrigin: { sessionId: "link-1", label: "Laptop", access: "full-access" },
      };
      expect(
        yield* refusal(scopeOf({ thread: linked.shell.id }), { star: "vega-id", message: "x" }),
      ).toBeUndefined();
      // A thread narrower than the Star's conversation.
      worker.shell = { ...worker.shell, runtimeMode: "approval-required" };
      expect(yield* refusal(scopeOf({ thread: "worker" }), { star: "vega-id", message: "x" })).toBe(
        "runtime_mode_escalation_denied",
      );
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect(
  "pult_star_message lands in the channel the call names, else the caller's tag beside the Star's child tag, else the default channel",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
      const server = yield* fakeServer;
      const context = yield* Layer.build(
        PluginLoader.layer(bundledPlugins).pipe(
          Layer.provideMerge(ExtensionUi.layer),
          Layer.provideMerge(layerNoStoredEvents),
          Layer.provideMerge(Layer.mergeAll(server.layer, McpHttpServer.layerInProcessMcpServer)),
        ),
      );
      const mcp = Context.get(context, McpServer.McpServer);
      const call = (caller: string, args: Record<string, unknown>) =>
        mcp.callTool({ name: "pult_star_message", arguments: args }).pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            scopeOf({ thread: caller }),
          ),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.map((result) => {
            const text = result.content[0];
            return {
              isError: result.isError === true,
              body: text?.type === "text" ? JSON.parse(text.text) : undefined,
            };
          }),
        );
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      /** A Star's folder and project; `lines` end its record. */
      const starAt = (folder: string, id: string, name: string, lines = "") =>
        Effect.gen(function* () {
          const root = path.join(server.directory, folder);
          yield* fs.makeDirectory(path.join(root, ".pult"), { recursive: true });
          yield* fs.writeFileString(
            path.join(root, ".pult/star.yaml"),
            `id: "${id}"\nname: "${name}"\ntint: "amber"\ncreated: "2026-11-10T09:00:00.000Z"\n${lines}`,
          );
          return yield* server.projects.service.create({
            projectId: ProjectId.make(`p-${id}`),
            title: name,
            workspaceRoot: root,
          });
        });
      // Its record names `user` its default channel, as the live Stars' do.
      const vega = yield* starAt("star", "vega-id", "Vega", "default-channel: user\n");
      const deneb = yield* starAt("star-2", "deneb-id", "Deneb");
      /** An open conversation, idle with its cache warm. */
      const conversation = (projectId: ProjectId, id: string, tags: ReadonlyArray<string>) =>
        server.threads.add(
          projectId,
          id,
          {
            createdAt: at("2026-11-10T12:50:00.000Z"),
            promptCacheExpiresAt: at("2026-11-10T13:30:00.000Z"),
            runtimeMode: "auto",
            tags: [...tags],
          },
          [run(`${id}-run`, "completed")],
        );
      const user = conversation(vega.id, "vega-user", ["pult:channel:user"]);
      const work = conversation(vega.id, "vega-work", ["pult:channel:work"]);
      const denebReview = conversation(deneb.id, "deneb-review", ["pult:channel:review"]);
      denebReview.shell = {
        ...denebReview.shell,
        runtimeMode: "full-access",
        activeRunId: RunId.make("deneb-run"),
      };
      const repo = yield* server.projects.service.create({
        projectId: ProjectId.make("p-repo"),
        title: "Repo",
        workspaceRoot: `${server.tmp}/repo`,
        createWorkspaceRootIfMissing: true,
      });
      const child = (id: string, tags: ReadonlyArray<string>) =>
        server.threads.add(repo.id, id, {
          title: id,
          runtimeMode: "full-access",
          activeRunId: RunId.make(`${id}-run`),
          tags: [...tags],
        });
      child("builder", ["pult:child:star:vega-id", "pult:channel:unit-2"]);
      child("untagged", ["pult:child:star:vega-id"]);
      child("foreign", ["pult:child:star:deneb-id", "pult:channel:unit-2"]);
      const landed = () => {
        const message = server.threads.messages.at(-1);
        const thread = message === undefined ? undefined : server.threads.byId(message.threadId);
        return {
          thread: thread?.shell.id,
          tags: thread?.shell.tags,
          line: message?.header?.line,
          caption: message?.header?.caption,
          text: message?.text,
        };
      };

      // A child tagged for a channel wakes it in a thread of its own, user and work untouched.
      expect((yield* call("builder", { star: "vega-id", message: "Done." })).body.outcome).toBe(
        "launched",
      );
      expect(landed()).toEqual({
        thread: "launched-1",
        tags: ["pult:channel:unit-2"],
        line: '[From thread builder "builder" in project "Repo", to your channel unit-2]',
        caption: {
          reply: false,
          lead: "From",
          name: "builder",
          open: { thread: "builder" },
          note: null,
        },
        text: "Done.",
      });
      expect([user.runs.length, work.runs.length]).toEqual([1, 1]);
      // No channel tag, or another Star's child tag beside one: the record's default channel.
      yield* call("untagged", { star: "vega-id", message: "Done." });
      expect(landed().thread).toBe(user.shell.id);
      yield* call("foreign", { star: "vega-id", message: "Done." });
      expect(landed().thread).toBe(user.shell.id);
      expect(work.runs.length).toBe(1);
      // The call's channel wins over the tag.
      yield* call("builder", { star: "vega-id", message: "Elsewhere.", channel: "unit-3" });
      expect(landed().tags).toEqual(["pult:channel:unit-3"]);
      // Another Star names a channel and is named with its own.
      yield* call("deneb-review", { star: "vega-id", message: "A question.", channel: "work" });
      expect(landed()).toEqual({
        thread: work.shell.id,
        tags: ["pult:channel:work"],
        line: '[From Star "Deneb" (deneb-id), its channel review, to your channel work]',
        caption: { reply: false, lead: "From", name: "Deneb", open: null, note: "review" },
        text: "A question.",
      });
      // A channel that is no slug is invalid parameters, and nothing lands.
      const count = server.threads.messages.length;
      const invalid = yield* Effect.flip(
        call("builder", { star: "vega-id", message: "x", channel: "Unit 2" }),
      );
      expect(invalid).toBeInstanceOf(McpSchema.InvalidParams);
      expect(server.threads.messages.length).toBe(count);
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect(
  "a Star asks to sleep with pult_star_sleep, and any other caller is refused or not offered it",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
      const server = yield* fakeServer;
      const context = yield* Layer.build(
        PluginLoader.layer(bundledPlugins).pipe(
          Layer.provideMerge(ExtensionUi.layer),
          Layer.provideMerge(layerNoStoredEvents),
          Layer.provideMerge(Layer.mergeAll(server.layer, McpHttpServer.layerInProcessMcpServer)),
        ),
      );
      const mcp = Context.get(context, McpServer.McpServer);
      expect(mcp.tools.map((each) => each.tool.name)).toContain("pult_star_sleep");
      const call = (scope: McpInvocationContext.McpInvocationScope) =>
        mcp.callTool({ name: "pult_star_sleep", arguments: {} }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.map((result) => {
            const text = result.content[0];
            const body = text?.type === "text" ? JSON.parse(text.text) : undefined;
            return result.isError === true ? { refused: body.code, why: body.message } : body;
          }),
        );

      // An old Star, made by hand through Stars of the test's own over the same fake server.
      const star = yield* server.oldStar(yield* Stars.make.pipe(Effect.provide(server.layer)));
      const later = { promptCacheExpiresAt: at("2026-11-10T13:30:00.000Z") };
      const own = server.threads.add(
        star.projectId,
        "star-thread",
        {
          ...later,
          createdAt: at("2026-11-10T12:50:00.000Z"),
          activeRunId: RunId.make("star-run"),
        },
        // The fake's wait answers the run as it is: the turn has completed.
        [run("star-run", "completed")],
      );
      const below = server.threads.add(star.projectId, "below", {
        activeRunId: RunId.make("below-run"),
        lineage: {
          parentThreadId: own.shell.id,
          relationshipToParent: "subagent",
          rootThreadId: own.shell.id,
        },
      });
      const repo = yield* server.projects.service.create({
        projectId: ProjectId.make("p-repo"),
        title: "Repo",
        workspaceRoot: `${server.tmp}/repo`,
        createWorkspaceRootIfMissing: true,
      });
      server.threads.add(repo.id, "worker", { activeRunId: RunId.make("worker-run") });
      // A thread a link paired below full access launched into the Star's project.
      const fenced = server.threads.add(star.projectId, "fenced", {
        ...later,
        createdAt: at("2026-11-10T12:55:00.000Z"),
        activeRunId: RunId.make("fenced-run"),
        linkOrigin: { sessionId: "link-1", label: "Laptop", access: "read-only" },
      });
      // A Star's conversation with no turn on, whose background subagent still holds the credential.
      const idle = server.threads.add(star.projectId, "idle", {
        ...later,
        pendingBackgroundTasks: [
          {
            kind: "subagent",
            taskId: "task-1",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
        ],
      });

      const noStar = {
        refused: "invalid_request",
        why: expect.stringContaining("this thread is none"),
      };
      expect(yield* call(scopeOf({ thread: "worker" }))).toMatchObject(noStar);
      expect(yield* call(scopeOf({ thread: below.shell.id }))).toMatchObject(noStar);
      expect(yield* call(scopeOf({ thread: fenced.shell.id }))).toMatchObject(noStar);
      expect(yield* call(scopeOf({ thread: idle.shell.id }))).toMatchObject({
        refused: "invalid_request",
        why: expect.stringContaining("no turn on"),
      });
      // A thread-bound tool is not offered to an outside client at all.
      const outside = yield* Effect.exit(call(scopeOf({ client: "full-access" })));
      expect(Exit.isFailure(outside) && Cause.pretty(outside.cause)).toContain("not found");
      expect(server.threads.settles).toEqual([]);

      expect(yield* call(scopeOf({ thread: own.shell.id }))).toEqual({
        star: { id: star.id, name: "Star" },
        message: expect.stringContaining("falls asleep when this turn ends"),
      });
      // The request's fiber settles the conversation once the turn has ended.
      yield* server.threads.settled(1);
      expect(server.threads.settles).toEqual([own.shell.id]);
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect(
  "pult_star_list lists this server's Stars by name, each with its record's description",
  () =>
    Effect.gen(function* () {
      const server = yield* fakeServer;
      const context = yield* Layer.build(
        PluginLoader.layer(bundledPlugins).pipe(
          Layer.provideMerge(ExtensionUi.layer),
          Layer.provideMerge(layerNoStoredEvents),
          Layer.provideMerge(Layer.mergeAll(server.layer, McpHttpServer.layerInProcessMcpServer)),
        ),
      );
      const mcp = Context.get(context, McpServer.McpServer);
      const call = (scope: McpInvocationContext.McpInvocationScope) =>
        mcp.callTool({ name: "pult_star_list", arguments: {} }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.map((result) => {
            const text = result.content[0];
            const body = text?.type === "text" ? JSON.parse(text.text) : undefined;
            return result.isError === true ? { refused: body.code } : body;
          }),
        );
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const starAt = (folder: string, id: string, lines: string) =>
        Effect.gen(function* () {
          const root = path.join(server.directory, folder);
          yield* fs.makeDirectory(path.join(root, ".pult"), { recursive: true });
          yield* fs.writeFileString(
            path.join(root, ".pult/star.yaml"),
            `id: "${id}"\n${lines}tint: "amber"\ncreated: "2026-11-10T09:00:00.000Z"\n`,
          );
          yield* server.projects.service.create({
            projectId: ProjectId.make(`p-${id}`),
            title: id,
            workspaceRoot: root,
          });
        });
      // A record written before the field, with no description line.
      yield* starAt("star", "vega-id", 'name: "Vega"\n');
      yield* starAt("star-2", "deneb-id", 'name: "Deneb"\ndescription: "Lead of the Pult track"\n');
      const repo = yield* server.projects.service.create({
        projectId: ProjectId.make("p-repo"),
        title: "Repo",
        workspaceRoot: `${server.tmp}/repo`,
        createWorkspaceRootIfMissing: true,
      });
      server.threads.add(repo.id, "worker", { activeRunId: RunId.make("worker-run") });
      const fenced = server.threads.add(repo.id, "fenced", {
        activeRunId: RunId.make("fenced-run"),
        linkOrigin: { sessionId: "link-1", label: "Laptop", access: "read-only" },
      });

      expect(yield* call(scopeOf({ thread: "worker" }))).toEqual({
        stars: [
          { id: "deneb-id", name: "Deneb", description: "Lead of the Pult track" },
          { id: "vega-id", name: "Vega", description: "" },
        ],
      });
      // A thread-bound tool is not offered to an outside client at all.
      const outside = yield* Effect.exit(call(scopeOf({ client: "full-access" })));
      expect(Exit.isFailure(outside) && Cause.pretty(outside.cause)).toContain("not found");
      expect(yield* call(scopeOf({ thread: fenced.shell.id }))).toEqual({
        refused: "capability_denied",
      });
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect(
  "the watcher tools: the guide with its reference, a check only full access runs, a list fenced work may not read",
  () =>
    Effect.gen(function* () {
      const server = yield* fakeServer;
      const context = yield* Layer.build(
        PluginLoader.layer(bundledPlugins).pipe(
          Layer.provideMerge(ExtensionUi.layer),
          Layer.provideMerge(layerNoStoredEvents),
          Layer.provideMerge(Layer.mergeAll(server.layer, McpHttpServer.layerInProcessMcpServer)),
        ),
      );
      const mcp = Context.get(context, McpServer.McpServer);
      const call = (thread: string, name: string, args: Record<string, unknown> = {}) =>
        mcp.callTool({ name, arguments: args }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scopeOf({ thread })),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.map((result) => {
            const text = result.content[0];
            const body = text?.type === "text" ? JSON.parse(text.text) : undefined;
            return result.isError === true ? { refused: body.code } : body;
          }),
        );
      const repo = yield* server.projects.service.create({
        projectId: ProjectId.make("p-repo"),
        title: "Repo",
        workspaceRoot: `${server.tmp}/repo`,
        createWorkspaceRootIfMissing: true,
      });
      const worker = server.threads.add(repo.id, "worker", {
        activeRunId: RunId.make("worker-run"),
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
      });
      const full = server.threads.add(repo.id, "full", {
        activeRunId: RunId.make("full-run"),
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const fenced = server.threads.add(repo.id, "fenced", {
        activeRunId: RunId.make("fenced-run"),
        runtimeMode: "full-access",
        interactionMode: "default",
        linkOrigin: { sessionId: "link-1", label: "Laptop", access: "read-only" },
      });

      const { guide } = yield* call(worker.shell.id, "pult_watcher_guide");
      expect(guide).toMatch(/^# Writing a watcher\n/);
      // The worked example's files, as they are in the tree.
      expect(guide).toContain("## The worked example: `report-back.watcher/`");
      expect(guide).toContain("tools: [reportBack.with({ day })]");
      expect(guide).toContain("`report-back.watcher/main.test.ts`:");
      // The reference, derived from both groups: a call with its description, an event source.
      expect(guide).toContain("\n# Reference\n");
      expect(guide).toContain("## `pult`");
      expect(guide).toContain("## `monore`");
      expect(guide).toContain("Launch a thread at a folder, once per key");
      expect(guide).toContain("pult.threads.runEnded");

      // Running a watcher's tests is work with the server's rights.
      expect(yield* call(worker.shell.id, "pult_watcher_check", { path: "/nowhere" })).toEqual({
        refused: "capability_denied",
      });
      expect(yield* call(full.shell.id, "pult_watcher_check", { path: "probe.watcher" })).toEqual({
        refused: "invalid_request",
      });

      expect(yield* call(worker.shell.id, "pult_watcher_list")).toEqual({
        watchersOff: false,
        watchers: [],
      });
      expect(yield* call(fenced.shell.id, "pult_watcher_list")).toEqual({
        refused: "capability_denied",
      });
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect(
  "an agent prepares a draft that a page edits and sends, and the draft tools read it as threads are read",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-02T01:00:00.000Z"));
      const server = yield* fakeServer;
      const context = yield* Layer.build(
        PluginLoader.layer(bundledPlugins).pipe(
          Layer.provideMerge(ExtensionUi.layer),
          Layer.provideMerge(layerNoStoredEvents),
          Layer.provideMerge(Layer.mergeAll(server.layer, McpHttpServer.layerInProcessMcpServer)),
        ),
      );
      const loader = Context.get(context, PluginLoader.PluginLoader);
      const mcp = Context.get(context, McpServer.McpServer);
      const call = (thread: string, name: string, args: Record<string, unknown>) =>
        mcp.callTool({ name, arguments: args }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scopeOf({ thread })),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.map((result) => {
            const text = result.content[0];
            const body = text?.type === "text" ? JSON.parse(text.text) : undefined;
            return result.isError === true ? { refused: body.code } : body;
          }),
        );
      const web = HttpRouter.toWebHandler(
        PluginsHttp.layerRoutes(loader).pipe(
          Layer.provideMerge(Layer.succeed(EnvironmentAuth.EnvironmentAuth, environmentAuth)),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
      const send = (method: string, path: string, body?: unknown) =>
        Effect.promise(async () => {
          const response = await web.handler(
            new Request(`http://127.0.0.1/api/plugins/pult${path}`, {
              method,
              headers: { authorization: "Bearer writer", "content-type": "application/json" },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            }),
          );
          const text = await response.text();
          return { status: response.status, body: text === "" ? undefined : JSON.parse(text) };
        });
      const repo = yield* server.projects.service.create({
        projectId: ProjectId.make("p-repo"),
        title: "Repo",
        workspaceRoot: `${server.tmp}/repo`,
        createWorkspaceRootIfMissing: true,
      });
      const worker = server.threads.add(repo.id, "worker", {
        activeRunId: RunId.make("worker-run"),
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
      });
      const full = server.threads.add(repo.id, "full", {
        activeRunId: RunId.make("full-run"),
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const fenced = server.threads.add(repo.id, "fenced", {
        activeRunId: RunId.make("fenced-run"),
        runtimeMode: "full-access",
        interactionMode: "default",
        linkOrigin: { sessionId: "link-1", label: "Laptop", access: "read-only" },
      });

      // Modes above the caller's are refused, as for a launch; omitted, the project, model and modes are the caller's.
      expect(
        yield* call(worker.shell.id, "pult_thread_draft_create", {
          title: "Design talk",
          runtimeMode: "full-access",
        }),
      ).toEqual({ refused: expect.stringContaining("escalation") });
      const created = yield* call(worker.shell.id, "pult_thread_draft_create", {
        title: "Design talk",
        message: "Let us talk about X.",
        tags: ["pult:child"],
        clientRequestId: "once",
      });
      // A retry with the same key is the same draft.
      expect(
        yield* call(worker.shell.id, "pult_thread_draft_create", {
          title: "Design talk",
          clientRequestId: "once",
        }),
      ).toEqual(created);
      const { draftId } = created as { draftId: string };
      expect(server.threads.receipts.size).toBe(0);
      expect(yield* call(worker.shell.id, "pult_thread_draft_read", { draftId })).toEqual({
        draftId,
        title: "Design talk",
        message: "Let us talk about X.",
        projectId: repo.id,
        tags: ["pult:child"],
        modelSelection: worker.shell.modelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        snoozedUntil: null,
      });

      // The page reads it with its text, and saves the user's edit and snooze; the tools read them.
      const page = yield* send("GET", "/drafts");
      expect(page.status).toBe(200);
      expect(page.body.drafts).toMatchObject([{ id: draftId, message: "Let us talk about X." }]);
      expect(typeof page.body.directory).toBe("string");
      expect(
        (yield* send("POST", `/drafts/${draftId}`, {
          message: "Edited by the user.",
          snoozedUntil: "2026-12-02T09:00:00.000Z",
        })).status,
      ).toBe(200);
      expect(yield* call(full.shell.id, "pult_thread_draft_list", { snoozed: true })).toEqual({
        drafts: [
          {
            draftId,
            title: "Design talk",
            projectId: repo.id,
            tags: ["pult:child"],
            snoozedUntil: "2026-12-02T09:00:00.000Z",
          },
        ],
        nextCursor: null,
        total: 1,
      });
      expect(
        yield* call(full.shell.id, "pult_thread_draft_list", { snoozed: false }),
      ).toMatchObject({
        drafts: [],
      });

      // An agent changes it within its modes; one below the draft's may not.
      expect(
        yield* call(full.shell.id, "pult_thread_draft_update", {
          draftId,
          title: "Design talk on X",
          runtimeMode: "full-access",
        }),
      ).toEqual({ draftId });
      expect(
        yield* call(worker.shell.id, "pult_thread_draft_update", { draftId, title: "Mine" }),
      ).toEqual({ refused: expect.stringContaining("escalation") });
      // Work a fenced link started changes no draft, which holds no link.
      for (const tool of ["pult_thread_draft_update", "pult_thread_draft_delete"])
        expect(yield* call(fenced.shell.id, tool, { draftId })).toEqual({
          refused: "capability_denied",
        });
      expect(yield* call(worker.shell.id, "pult_thread_draft_read", { draftId })).toMatchObject({
        title: "Design talk on X",
        message: "Edited by the user.",
        runtimeMode: "full-access",
      });

      // Sent from a page: started with its thread, it is listed only on asking and is its thread's.
      expect((yield* send("POST", `/drafts/${draftId}/start`, { threadId: "sent" })).status).toBe(
        200,
      );
      expect((yield* send("GET", "/drafts")).body.drafts).toEqual([]);
      yield* TestClock.adjust("1 minute");
      const other = (yield* call(worker.shell.id, "pult_thread_draft_create", {
        title: "Another",
      })) as { draftId: string };
      expect(yield* call(full.shell.id, "pult_thread_draft_read", { draftId })).toEqual({
        draftId,
        title: "Design talk on X",
        threadId: "sent",
      });
      // Listed without its started one, then with it beside the open one, newest first.
      expect(yield* call(full.shell.id, "pult_thread_draft_list", {})).toMatchObject({
        drafts: [{ draftId: other.draftId, title: "Another" }],
        total: 1,
      });
      expect(yield* call(full.shell.id, "pult_thread_draft_list", { started: true })).toMatchObject(
        { drafts: [{ draftId: other.draftId }, { draftId, threadId: "sent" }], total: 2 },
      );
      expect(
        yield* call(full.shell.id, "pult_thread_draft_list", { started: true, titleContains: "x" }),
      ).toMatchObject({ drafts: [{ draftId, title: "Design talk on X" }], total: 1 });
      expect(yield* call(full.shell.id, "pult_thread_draft_delete", { draftId })).toEqual({
        refused: "invalid_request",
      });
      expect((yield* send("POST", `/drafts/${draftId}`, { message: "late" })).status).toBe(409);

      // Discarded from a page or deleted by an agent, a draft is gone for both.
      expect((yield* send("POST", `/drafts/${other.draftId}/discard`)).status).toBe(200);
      expect(
        yield* call(worker.shell.id, "pult_thread_draft_read", { draftId: other.draftId }),
      ).toEqual({ refused: "invalid_request" });
      const third = (yield* call(worker.shell.id, "pult_thread_draft_create", {
        title: "Third",
      })) as { draftId: string };
      expect(
        yield* call(worker.shell.id, "pult_thread_draft_delete", { draftId: third.draftId }),
      ).toEqual({ draftId: third.draftId });
      expect((yield* send("GET", "/drafts")).body.drafts).toEqual([]);
      expect((yield* send("POST", `/drafts/${third.draftId}/discard`)).status).toBe(404);

      // New Thread in a page makes a draft by the id it picked, untitled, in its modes; made again, it is the same draft.
      const own = {
        title: "",
        projectId: repo.id,
        message: "",
        workspaceStrategy: null,
        tags: [],
        modelSelection: null,
        runtimeMode: "full-access",
        interactionMode: "plan",
      };
      const made = yield* send("POST", "/drafts/page-1/create", own);
      expect(made).toMatchObject({
        status: 200,
        body: { ...own, id: "page-1", snoozedUntil: null },
      });
      expect(
        (yield* send("POST", "/drafts/page-1/create", { ...own, message: "again" })).body,
      ).toEqual(made.body);
      expect((yield* send("POST", "/drafts/a.b/create", own)).status).toBe(400);
      expect(
        yield* call(full.shell.id, "pult_thread_draft_read", { draftId: "page-1" }),
      ).toMatchObject({ title: "", interactionMode: "plan" });
      // A project picked on its tab is the draft's.
      const moved = yield* server.projects.service.create({
        projectId: ProjectId.make("p-other"),
        title: "Other",
        workspaceRoot: `${server.tmp}/other`,
        createWorkspaceRootIfMissing: true,
      });
      expect((yield* send("POST", "/drafts/page-1", { projectId: moved.id })).body).toMatchObject({
        id: "page-1",
        projectId: moved.id,
      });
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("pult_usage_limits refreshes stale limits, then paces each window on working days", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-16T12:44:00.000Z"));
    const server = yield* fakeServer;
    const provider = (
      instanceId: string,
      driver: string,
      displayName: string,
      email: string,
      usageLimits: ServerProviderUsageLimits,
    ) =>
      ({
        instanceId,
        driver,
        displayName,
        enabled: true,
        installed: true,
        availability: "available",
        auth: { status: "authenticated", email, label: "Max" },
        usageLimits,
      }) as unknown as ServerProvider;
    server.limits.providers = [
      provider("claude", "claudeAgent", "Claude", "a@example.com", {
        checkedAt: "2026-11-16T12:58:00.000Z",
        windows: [
          // Three of five hours gone, 70% spent: more than five points past even pace.
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: 70,
            resetsAt: "2026-11-16T15:00:00.000Z",
            windowDurationMins: 300,
          },
          // Nothing spent, still shown.
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 0,
            resetsAt: "2026-11-20T13:00:00.000Z",
            windowDurationMins: 10080,
          },
        ],
      }),
      provider("codex", "codex", "Codex", "b@example.com", {
        checkedAt: "2026-11-16T12:40:00.000Z",
        windows: [
          // No reset clock: no pace, and the 95% rule alone.
          { id: "primary", kind: "session", label: "Session", usedPercent: 97 },
          {
            id: "secondary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 30,
            resetsAt: "2026-11-18T13:00:00.000Z",
            windowDurationMins: 10080,
          },
        ],
      }),
      provider("codex-work", "codex", "Codex Work", "w@example.com", {
        checkedAt: "2026-11-16T12:59:00.000Z",
        windows: [],
        unavailable: { reason: "probeFailed", message: "Codex could not read its limits." },
      }),
    ];
    server.limits.sources = [
      {
        id: "hub" as never,
        kind: "cliproxy",
        label: "Hub",
        checkedAt: "2026-11-16T12:59:00.000Z",
        accounts: [
          {
            id: "c@example.com.json",
            driver: "claudeAgent" as never,
            email: "c@example.com",
            plan: "Pro",
            usageLimits: {
              checkedAt: "2026-11-16T12:59:00.000Z",
              windows: [
                {
                  id: "seven_day",
                  kind: "weekly",
                  label: "Weekly",
                  usedPercent: 50,
                  resetsAt: "2026-11-19T13:00:00.000Z",
                  windowDurationMins: 10080,
                },
              ],
            },
          },
        ],
      },
      {
        id: "old-hub" as never,
        kind: "cliproxy",
        label: "Old hub",
        checkedAt: "2026-11-16T12:59:00.000Z",
        accounts: [],
        error: "Connection refused.",
      },
    ];
    const context = yield* Layer.build(
      PluginLoader.layer(bundledPlugins).pipe(
        Layer.provideMerge(ExtensionUi.layer),
        Layer.provideMerge(layerNoStoredEvents),
        Layer.provideMerge(Layer.mergeAll(server.layer, McpHttpServer.layerInProcessMcpServer)),
      ),
    );
    const mcp = Context.get(context, McpServer.McpServer);
    const read = Effect.gen(function* () {
      const result = yield* mcp.callTool({ name: "pult_usage_limits", arguments: {} }).pipe(
        // A read-only client reads them too.
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeOf({ client: "read-only" }),
        ),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
        // The pace counts working days at the server's midnights: Buenos Aires', UTC-3 with no DST.
        Effect.provideService(
          DateTime.CurrentTimeZone,
          DateTime.zoneMakeNamedUnsafe("America/Argentina/Buenos_Aires"),
        ),
      );
      const text = result.content[0];
      expect(result.isError).not.toBe(true);
      return text?.type === "text" ? JSON.parse(text.text) : undefined;
    });
    const checkedAt = (answer: { accounts: ReadonlyArray<{ checkedAt: string }> }) =>
      answer.accounts.map((account) => account.checkedAt);
    // Codex was read four minutes ago, the rest later: all fresh, no refresh.
    yield* read;
    expect(server.limits.refreshed).toEqual([]);
    // Codex was read twenty minutes ago: the read refreshes first, once, and answers the new read.
    yield* TestClock.adjust("16 minutes");
    server.limits.onRefresh = () => {
      server.limits.providers = server.limits.providers.map((provider) =>
        provider.instanceId === "codex"
          ? {
              ...provider,
              usageLimits: { ...provider.usageLimits!, checkedAt: "2026-11-16T13:00:00.000Z" },
            }
          : provider,
      );
    };
    expect(yield* read).toEqual({
      now: "2026-11-16T13:00:00.000Z",
      accounts: [
        {
          provider: "claudeAgent",
          displayName: "Claude",
          email: "a@example.com",
          plan: "Max",
          hub: null,
          checkedAt: "2026-11-16T12:58:00.000Z",
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              lengthMins: 300,
              usedPercent: 70,
              resetsAt: "2026-11-16T15:00:00.000Z",
              evenPercent: 60,
              warning: true,
            },
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              lengthMins: 10080,
              usedPercent: 0,
              resetsAt: "2026-11-20T13:00:00.000Z",
              // Monday 10:00 in Buenos Aires: 24 of the window's 120 working hours gone, not 3 of 7 days.
              evenPercent: 20,
              warning: false,
            },
          ],
        },
        {
          provider: "codex",
          displayName: "Codex",
          email: "b@example.com",
          plan: "Max",
          hub: null,
          checkedAt: "2026-11-16T13:00:00.000Z",
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "Session",
              lengthMins: null,
              usedPercent: 97,
              resetsAt: null,
              evenPercent: null,
              warning: true,
            },
            {
              id: "secondary",
              kind: "weekly",
              label: "Weekly",
              lengthMins: 10080,
              usedPercent: 30,
              resetsAt: "2026-11-18T13:00:00.000Z",
              evenPercent: 60,
              warning: false,
            },
          ],
        },
        {
          provider: "claudeAgent",
          displayName: null,
          email: "c@example.com",
          plan: "Pro",
          hub: "Hub",
          checkedAt: "2026-11-16T12:59:00.000Z",
          windows: [
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              lengthMins: 10080,
              usedPercent: 50,
              resetsAt: "2026-11-19T13:00:00.000Z",
              // Two of five working days gone: ten points past, though the calendar's 57.1 is not.
              evenPercent: 40,
              warning: true,
            },
          ],
        },
      ],
      // The account whose read failed is no account, only its notice.
      notices: ["Codex Work: Codex could not read its limits.", "Old hub: Connection refused."],
    });
    expect(server.limits.refreshed).toEqual(["providers", "sources"]);
    // Claude's read is now eight minutes old; this refresh reads nothing new, as a failed one keeps the old reads.
    server.limits.onRefresh = () => {};
    yield* TestClock.adjust("6 minutes");
    const stale = [
      "2026-11-16T12:58:00.000Z",
      "2026-11-16T13:00:00.000Z",
      "2026-11-16T12:59:00.000Z",
    ];
    expect(checkedAt(yield* read)).toEqual(stale);
    expect(server.limits.refreshed).toHaveLength(4);
    // Inside five minutes of that attempt, still stale, no second one.
    yield* TestClock.adjust("4 minutes");
    expect(checkedAt(yield* read)).toEqual(stale);
    expect(server.limits.refreshed).toHaveLength(4);
    // Friday 14:40 in Buenos Aires, in a week that reset Tuesday 02:00 UTC: 87h40m of its 120 working
    // hours gone, so 61% spent is on pace, where the calendar's 52.2 would warn.
    yield* TestClock.setTime(Date.parse("2026-11-20T17:40:00.000Z"));
    server.limits.providers = server.limits.providers.map((provider) =>
      provider.instanceId === "claude"
        ? {
            ...provider,
            usageLimits: {
              checkedAt: "2026-11-20T17:39:00.000Z",
              windows: [
                {
                  id: "seven_day",
                  kind: "weekly",
                  label: "Weekly",
                  usedPercent: 61,
                  resetsAt: "2026-11-24T02:00:00.000Z",
                  windowDurationMins: 10080,
                },
              ],
            },
          }
        : provider,
    );
    const friday = yield* read;
    expect(friday.accounts[0].windows).toEqual([
      expect.objectContaining({ id: "seven_day", evenPercent: 73.1, warning: false }),
    ]);
  }).pipe(Effect.scoped, Effect.provide(services)),
);
