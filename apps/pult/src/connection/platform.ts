import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  ConnectionBlockedError,
  type ConnectionCredential,
  ConnectionTransientError,
  type ConnectionProfile,
  Connectivity,
  CredentialStore,
  type NetworkStatus,
  type PlatformConnectionRegistration,
  ProfileStore,
  Wakeups,
} from "@t3tools/client-runtime/connection";
import {
  ClientCapabilities,
  Persistence,
  PlatformConnectionSource,
} from "@t3tools/client-runtime/platform";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";

import { connectionStorageLayer } from "../../view/environmentCache.ts";
import { desktopHost } from "../desktop/host.ts";

const unsupported = (detail: string) =>
  Effect.fail(new ConnectionBlockedError({ reason: "unsupported", detail }));

/**
 * Events of `target` as a stream of `value`, for the runtime's network and wakeup sources, each
 * kept only if `when` holds as it fires.
 */
function domEvents<A>(
  target: EventTarget,
  events: ReadonlyArray<[string, A]>,
  when: () => boolean = () => true,
) {
  return Stream.callback<A>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() =>
        events.map(([type, value]) => {
          const listener = () => {
            if (when()) Queue.offerUnsafe(queue, value);
          };
          target.addEventListener(type, listener);
          return () => target.removeEventListener(type, listener);
        }),
      ),
      (stops) => Effect.sync(() => stops.forEach((stop) => stop())),
    ).pipe(Effect.asVoid),
  );
}

const networkStatus = (): NetworkStatus => (navigator.onLine ? "online" : "offline");

/**
 * Upstream web's mapping (`apps/web/src/connection/platform.ts`): the page turning visible is
 * `application-active`, which reconnects and resubscribes; a window focus is only
 * `application-focused`, which the supervisor never sees, so a switch back to the window sends
 * no probe and no resubscription.
 */
function wakeupEvents() {
  const visible = () => document.visibilityState === "visible";
  return Stream.merge(
    domEvents(document, [["visibilitychange", "application-active" as const]], visible),
    domEvents(window, [["focus", "application-focused" as const]], visible),
  );
}

/**
 * In memory: the page holds the environments `connection.ts` registers, and keeps no offline
 * copy of them, its catalog being the workbench's secret storage. The environment cache is the
 * exception: upstream's IndexedDB store, built whole with the others it makes and kept alone
 * (`pult/decisions`, `page-cache-store`); the others open nothing until used, and are never used.
 */
const layerStores = Layer.mergeAll(
  Layer.effectContext(
    Layer.build(connectionStorageLayer).pipe(
      Effect.map(Context.pick(Persistence.EnvironmentCacheStore)),
    ),
  ),
  Layer.sync(ProfileStore.ConnectionProfileStore, () => {
    const profiles = new Map<string, ConnectionProfile>();
    return ProfileStore.make({
      get: (id) => Effect.sync(() => Option.fromUndefinedOr(profiles.get(id))),
      put: (profile) => Effect.sync(() => void profiles.set(profile.connectionId, profile)),
      remove: (id) => Effect.sync(() => void profiles.delete(id)),
    });
  }),
  Layer.sync(CredentialStore.ConnectionCredentialStore, () => {
    const credentials = new Map<string, ConnectionCredential>();
    return CredentialStore.make({
      get: (id) => Effect.sync(() => Option.fromUndefinedOr(credentials.get(id))),
      put: (id, credential) => Effect.sync(() => void credentials.set(id, credential)),
      remove: (id) => Effect.sync(() => void credentials.delete(id)),
    });
  }),
  Layer.succeed(Persistence.ConnectionTargetStore, {
    list: Effect.succeed([]),
    listDisabled: Effect.succeed([]),
    listRemoved: Effect.succeed([]),
    listPinned: Effect.succeed([]),
    listLastConnectedRoutes: Effect.succeed(new Map()),
  }),
  Layer.succeed(Persistence.ConnectionRegistrationStore, {
    register: () => Effect.void,
    setRoutes: () => Effect.void,
    remove: () => Effect.void,
    setEnabled: () => Effect.void,
    forgetRemoved: Effect.void,
    setPinned: () => Effect.void,
    setLastConnectedRoute: () => Effect.void,
  }),
  Layer.succeed(
    TokenStore.RemoteDpopAccessTokenStore,
    TokenStore.make({
      get: () => Effect.succeedNone,
      put: () => Effect.void,
      remove: () => Effect.void,
    }),
  ),
);

const NO_CONNECT = "T3 Connect is not available in Pult.";

const layerCapabilities = Layer.mergeAll(
  Layer.succeed(ClientCapabilities.ClientPresentation, {
    metadata: { label: "Pult", deviceType: "desktop" },
  }),
  // The bearer of the app's own server, the primary environment in Pult.app (`connection.ts`), read from the app at each connect.
  Layer.succeed(ClientCapabilities.PrimaryEnvironmentAuth, {
    bearerToken: Effect.suspend(() => {
      const bridge = desktopHost();
      if (bridge === undefined) return Effect.succeedNone;
      return Effect.tryPromise({
        try: () => bridge.getLocalEnvironmentBearerToken(),
        catch: (cause) =>
          new ConnectionTransientError({
            reason: "remote-unavailable",
            detail: `Could not read the local server's credential: ${String(cause)}`,
          }),
      }).pipe(Effect.map(Option.some));
    }),
  }),
  Layer.succeed(ClientCapabilities.CloudSession, {
    identity: Effect.succeedNone,
    clerkToken: unsupported(NO_CONNECT),
  }),
  Layer.succeed(ClientCapabilities.RelayDeviceIdentity, { deviceId: Effect.succeedNone }),
  Layer.succeed(ClientCapabilities.SshEnvironmentGateway, {
    provision: () => unsupported("SSH environments are not available in Pult."),
    prepare: () => unsupported("SSH environments are not available in Pult."),
    disconnect: () => Effect.void,
  }),
  Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
    thumbprint: Effect.fail(
      new ManagedRelay.ManagedRelayDpopKeyLoadError({ keyStore: "indexed-db", cause: NO_CONNECT }),
    ),
    createProof: (input) =>
      Effect.fail(
        new ManagedRelay.ManagedRelayDpopProofCreationError({
          method: input.method,
          url: input.url,
          cause: NO_CONNECT,
        }),
      ),
  }),
);

/**
 * What the client runtime asks of the page: fetch, the browser's
 * WebSocket, one per environment, which the runtime dials anew on each reconnect, the browser's
 * network events, the page turning visible as the wakeup, and
 * the environments the shell connects as its platform registrations, the way
 * a desktop-local backend is registered, the app's own server in Pult.app as
 * the primary. T3 Connect (an empty relay URL disables the relay client) and
 * SSH are off.
 */
export function platformLayer(
  registrations: Stream.Stream<ReadonlyArray<PlatformConnectionRegistration>>,
) {
  return ManagedRelay.layer({ relayUrl: "", clientId: "t3-web" }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerRemoteHttpClient((input, init) => globalThis.fetch(input, init)),
        Socket.layerWebSocketConstructorGlobal,
        Connectivity.layer({
          status: Effect.sync(networkStatus),
          changes: domEvents<NetworkStatus>(window, [
            ["online", "online"],
            ["offline", "offline"],
          ]),
        }),
        Wakeups.layer({ changes: wakeupEvents() }),
        layerStores,
        layerCapabilities,
        Layer.succeed(PlatformConnectionSource.PlatformConnectionSource, { registrations }),
      ),
    ),
  );
}
