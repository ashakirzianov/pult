// Stands in for `apps/web`'s `src/connection/runtime.ts` (`../stubs.ts`): the
// thread view's state runtime over the connection the page owns. The page's
// runtime (`src/connection/`) is the client runtime's connection over the page's
// platform, one socket per environment; this adds what the app around the view brings
// (the client's sync engines, the snapshot loaders, background activity reports and the
// browser's Crypto), so the view and the shell share one registry, each
// environment's supervisor and its socket.
// Named in the declarations of `layerApp`, which `ShellConnectionServices` reads.
import type { EnvironmentRegistry as _EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import type { Persistence as _Persistence } from "@t3tools/client-runtime/platform";
import type {
  AssetUrlMinter as _AssetUrlMinter,
  ProjectFaviconUrls as _ProjectFaviconUrls,
} from "@t3tools/client-runtime/state/assets";
import type { PullRequestRefreshes as _PullRequestRefreshes } from "@t3tools/client-runtime/state/pull-requests";
import type { EnvironmentServers as _EnvironmentServers } from "@t3tools/client-runtime/state/server";
import type { EnvironmentSessions as _EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import type { EnvironmentShells as _EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentThreads as _EnvironmentThreads,
  ThreadCommandQueue as _ThreadCommandQueue,
} from "@t3tools/client-runtime/state/threads";
import type { VcsStatuses as _VcsStatuses } from "@t3tools/client-runtime/state/vcs";
import { ClientCapabilities } from "@t3tools/client-runtime/platform";
import * as ClientState from "@t3tools/client-runtime/state/client-state";
import { PullRequestDiffLoader } from "@t3tools/client-runtime/state/pull-requests";
import type { ServerConfigSubscriptionOptions } from "@t3tools/client-runtime/state/server";
import { ShellSnapshotLoader } from "@t3tools/client-runtime/state/shell";
import {
  BoundedThreadSnapshotLoader,
  ThreadHistoryController,
} from "@t3tools/client-runtime/state/threads";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";

import * as Dpop from "~/cloud/dpop";
import type * as Upstream from "~/connection/runtime";
import * as BackgroundActivityReporter from "~/lib/backgroundActivityReporter";
import { threadViewHostStarted } from "./host.ts";

const layerSnapshotLoader = Layer.mergeAll(
  BoundedThreadSnapshotLoader.layer,
  ShellSnapshotLoader.layer,
  ThreadHistoryController.layer,
  PullRequestDiffLoader.layer,
  Layer.succeed(ClientCapabilities.TimelineHistoryGaps, true),
);

type UpstreamServices =
  typeof Upstream.connectionAtomRuntime extends Atom.AtomRuntime<infer R, infer _E> ? R : never;

const layerApp = BackgroundActivityReporter.layer.pipe(
  Layer.provideMerge(ClientState.layer().pipe(Layer.provideMerge(layerSnapshotLoader))),
  Layer.provideMerge(
    Layer.mergeAll(
      BackgroundActivityReporter.layerObserver,
      // The browser's Crypto, which upstream's app provides with its DPoP keys.
      Dpop.layer,
    ),
  ),
);

/** What the shell's connection runtime must hold: everything upstream's runtime does, less what this file adds. */
export type ShellConnectionServices = Exclude<UpstreamServices, Layer.Success<typeof layerApp>>;

// Waits for the shell to start the view: the view's modules build this runtime as they load.
const layerShell = Layer.effectContext(
  Effect.promise(() => threadViewHostStarted().then((host) => host.connection())),
);

export const connectionAtomRuntime: typeof Upstream.connectionAtomRuntime = Atom.runtime(
  layerApp.pipe(Layer.provideMerge(layerShell)),
);

/**
 * What the view's server state (`apps/web`'s `state/server.ts`) subscribes to of each server's
 * config: the page's sessions' own options (`SERVER_CONFIG_OPTIONS`, `src/connection/connection.ts`),
 * kept equal to them, so the view replays the session's subscription rather than opening a second one.
 */
export const WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS = {
  environmentThemes: true,
  usageLimitSources: true,
  usageLimitsCommand: true,
  hostPressure: true,
} satisfies ServerConfigSubscriptionOptions;
