/**
 * Pult's plugin, compiled into the server and activated at startup
 * (docs/internals/plugins.md, Bundled plugins). Its routes are the one
 * `host.serve` dispatch below; its tools register last.
 */
import * as Asks from "./asks/asks.ts";
import * as AskRows from "./asks/rows.ts";
import * as AskTools from "./asks/tools.ts";
import * as Channels from "./channels/channels.ts";
import * as ChannelRows from "./channels/rows.ts";
import * as ChannelTools from "./channels/tools.ts";
import * as Conversations from "./conversation/conversation.ts";
import {
  Effect,
  HttpServerResponse,
  Layer,
  Path,
  type PluginHost,
  ProcessRunner,
  Scheduler,
  ServerConfig,
  ServerEnvironment,
  ThreadLaunchGuard,
} from "./host.ts";
import * as InstallAtRest from "./installAtRest/installAtRest.ts";
import * as UsageLimitsTool from "./limits/usageLimitsTool.ts";
import { runCommand } from "./schedules/command.ts";
import * as Schedules from "./schedules/schedules.ts";
import * as ChildFailures from "./stars/childFailures.ts";
import * as Delivery from "./stars/deliver.ts";
import * as Drafts from "./drafts/drafts.ts";
import { draftsRoute } from "./drafts/routes.ts";
import * as DraftTools from "./drafts/tools.ts";
import * as ListTool from "./stars/listTool.ts";
import * as MessageTool from "./stars/messageTool.ts";
import * as SleepTool from "./stars/sleepTool.ts";
import { starsRoute } from "./stars/routes.ts";
import { forAsks } from "./stars/forAsks.ts";
import { forChannels } from "./stars/forChannels.ts";
import { tellRetiredAsks } from "./stars/retiredAsks.ts";
import * as Stars from "./stars/stars.ts";
import * as Shelf from "./shelf/shelf.ts";
import * as SettledThreads from "./threads/settled.ts";
import * as MonoreDriver from "./monore/driver.ts";
import * as MonoreKept from "./monore/kept.ts";
import * as MonoreKind from "./monore/kind.ts";
import * as MonoreUsername from "./monore/username.ts";
import * as MonoreWatcherApi from "./monore/watcherApi.ts";
import { api } from "./watchers/derive/api.ts";
import { reference } from "./watchers/derive/reference.ts";
import { MonoreGroup } from "./watchers/package/monore.ts";
import { PultGroup } from "./watchers/package/pult.ts";
import * as PultWatcherApi from "./watchers/pultApi.ts";
import * as Watchers from "./watchers/runtime.ts";
import * as ChannelSource from "./watchers/sources/channels.ts";
import * as MonoreSource from "./watchers/sources/monore.ts";
import * as ThreadSources from "./watchers/sources/threads.ts";
import * as TimeSource from "./watchers/sources/time.ts";
import * as TimerSource from "./watchers/sources/timers.ts";
import * as WatcherTools from "./watchers/threadTools.ts";
import * as WatcherAuthoring from "./watchers/tools.ts";

/**
 * What this build does, one name per feature the page relies on; the page
 * reads it on each connect, and anything but this JSON means no plugin.
 * `star-schedules` only where this server fires them.
 */
const features: ReadonlyArray<string> = [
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
];

export const activate = Effect.fn("PultPlugin.activate")(function* (host: PluginHost) {
  // First, so the server's services read a monore checkout as one from here on.
  const monore = yield* MonoreDriver.make;
  yield* MonoreKind.register(monore);
  // What settling or archiving a thread does beyond upstream's settle.
  yield* SettledThreads.make();
  const deliverTo = yield* Delivery.make;
  const stars = yield* Stars.make;
  const delivering = deliverTo(stars);
  // One open conversation per channel: a launch into a channel that has one is refused.
  yield* (yield* ThreadLaunchGuard.ThreadLaunchGuard).register(stars.guardLaunch);
  const path = yield* Path.Path;
  const askStars = forAsks(stars, delivering, path, yield* ServerConfig.ServerConfig);
  // The asks and the channels share the plugin's one list of rows.
  const shelf = yield* Shelf.make(host.extension.ui);
  const asks = yield* Asks.make(host.extension, askStars);
  const askRows = yield* AskRows.make(host.extension, askStars, asks, shelf.part());
  const conversations = yield* Conversations.make();
  const channels = yield* Channels.make(
    Channels.channelsFolderOf(stars.directory, path),
    conversations,
  );
  const channelPeople = forChannels(
    stars,
    host.extension,
    yield* MonoreUsername.make(host.extension.dataDir),
    askStars,
  );
  const channelRows = yield* ChannelRows.make(
    host.extension,
    channels,
    channelPeople,
    shelf.part(),
  );
  const postToChannel: ChannelTools.PostToChannel = (slug, post) =>
    channels.post(slug, post).pipe(Effect.tap(() => channelRows.publish));
  // Delivery waits for the server's commands, so the Stars with files left in `.pult/asks/` are told apart.
  yield* tellRetiredAsks(stars, delivering.deliver).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not look for the Stars' retired asks.", { error }),
    ),
    Effect.forkDetach,
  );
  // The server's own runner, over the spawner of its context.
  const runner = yield* ProcessRunner.ProcessRunner.pipe(Effect.provide(ProcessRunner.layer));
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  // One source of monore's changes, the schedules' and the watchers'.
  const monoreChanged = yield* MonoreSource.make(`monore@${environmentId}`, monore);
  const schedules = yield* Schedules.make(
    stars,
    delivering.deliver,
    (root, command, stdin) =>
      runCommand(root, command, stdin).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
      ),
    monoreChanged,
  );
  yield* ChildFailures.make(stars, delivering.deliver);
  const readLimits = yield* UsageLimitsTool.makeRead();
  // Bundle Stars' watchers (`watchers-as-typescript-scripts.task`), on time, their own timers, this
  // server's threads, monore's changes and the channels' messages; the runtime adds its own failures.
  // A launch's list of tools, its inline tools answered by the runtime made after it.
  let watchers: Watchers.Runtime | undefined;
  const threadTools = yield* WatcherTools.make(
    (yield* Path.Path).join(host.extension.dataDir, "watchers", "thread-tools.json"),
    (request) =>
      watchers === undefined
        ? Effect.fail("The watchers have not started.")
        : watchers.call(request),
  );
  const timers = yield* TimerSource.make(`pult@${environmentId}`);
  const pultCalls = yield* PultWatcherApi.make(
    host.extension,
    readLimits,
    threadTools,
    {
      post: postToChannel,
      username: channelPeople.username,
    },
    timers.set,
  );
  const monoreCalls = yield* MonoreWatcherApi.make();
  watchers = yield* Watchers.make(
    stars,
    [
      yield* TimeSource.make(`pult@${environmentId}`),
      timers.source,
      ...ThreadSources.make(`pult@${environmentId}`, host.extension),
      monoreChanged,
      yield* ChannelSource.make(`pult@${environmentId}`, channels, conversations.text),
    ],
    (caller, recorder) => ({
      pult: api("pult", PultGroup, pultCalls(caller), recorder),
      monore: api("monore", MonoreGroup, monoreCalls(caller), recorder),
    }),
    threadTools.running,
  );
  yield* (yield* Scheduler.Scheduler).register("pult-watchers", watchers.pass);
  // Only where the desktop app opts its server in; elsewhere it builds to nothing.
  yield* Layer.build(InstallAtRest.layer);
  const kept = yield* MonoreKept.make(stars.directory, monore);
  const drafts = yield* Drafts.make(host.extension.dataDir);
  const tools = Layer.mergeAll(
    yield* MessageTool.make(stars, delivering.deliver),
    yield* ListTool.make(stars),
    yield* SleepTool.make(stars),
    UsageLimitsTool.make(readLimits),
    yield* DraftTools.make(drafts),
    yield* WatcherAuthoring.make(
      watchers,
      [reference("pult", PultGroup), reference("monore", MonoreGroup)],
      runner,
    ),
  );
  yield* host.serve((request, path) => {
    if ((request.method === "GET" || request.method === "HEAD") && path === "/about")
      return Effect.map(schedules.firing, (firing) =>
        HttpServerResponse.jsonUnsafe({
          features: firing ? [...features, "star-schedules"] : features,
        }),
      );
    if ((request.method === "GET" || request.method === "HEAD") && path === "/monore/kept")
      return kept.view.pipe(
        Effect.map((view) => HttpServerResponse.jsonUnsafe(view)),
        Effect.catch((error) =>
          Effect.succeed(HttpServerResponse.jsonUnsafe({ error: error.message }, { status: 500 })),
        ),
      );
    return (
      starsRoute(
        stars,
        schedules,
        delivering.pageWakeModel,
        { ensure: channels.ensure, show: channelRows.publish },
        request,
        path,
      ) ??
      draftsRoute(drafts, request, path) ??
      Effect.succeed(HttpServerResponse.empty({ status: 404 }))
    );
  });
  // A tool is replaced by name on every activation and never removed, so the tools register last.
  yield* Layer.build(tools);
  yield* AskTools.register(host.extension, askStars, asks, askRows);
  yield* ChannelTools.register(host.extension, postToChannel, channelPeople, environmentId);
});
