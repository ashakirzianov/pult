/**
 * The plugin surface over HTTP: the list, and the bundled plugins' own routes,
 * all behind the environment's session auth.
 */
import {
  AuthAccessWriteScope,
  type AuthEnvironmentScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import { bundledPlugins } from "./bundled.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as PluginLoader from "./PluginLoader.ts";

const authenticate = Effect.fn("plugins.authenticate")(function* (scope: AuthEnvironmentScope) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  if (!session.scopes.includes(scope)) {
    return yield* failEnvironmentScopeRequired(scope);
  }
  return session;
});

// Handlers run in the request fiber's context, which carries the server's services
// but not this layer's own, so the loader is resolved once here and closed over.
const layerList = (loader: PluginLoader.PluginLoader["Service"]) =>
  HttpRouter.add(
    "GET",
    "/api/plugins",
    Effect.gen(function* () {
      yield* authenticate(AuthOrchestrationReadScope);
      return HttpServerResponse.jsonUnsafe(yield* loader.list);
    }),
  );

// A plugin route reads with the read scope and does anything else with the write
// scope; the handler gets the session's scopes to gate further on its own.
const layerPluginRoutes = (loader: PluginLoader.PluginLoader["Service"]) =>
  HttpRouter.add(
    "*",
    "/api/plugins/:name/*",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const session = yield* authenticate(
        request.method === "GET" || request.method === "HEAD"
          ? AuthOrchestrationReadScope
          : AuthAccessWriteScope,
      );
      const params = yield* HttpRouter.params;
      const handler = loader.route(params.name ?? "");
      if (handler === undefined) {
        return HttpServerResponse.empty({ status: 404 });
      }
      return yield* handler(request, `/${params["*"] ?? ""}`, session.scopes).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("plugin route failed", { plugin: params.name, cause }).pipe(
            Effect.as(HttpServerResponse.empty({ status: 500 })),
          ),
        ),
      );
    }),
  );

/** The routes over a given loader; the server's `layer` provides the real one. */
export const layerRoutes = (loader: PluginLoader.PluginLoader["Service"]) =>
  Layer.mergeAll(layerList(loader), layerPluginRoutes(loader));

export const layer = Layer.unwrap(Effect.map(PluginLoader.PluginLoader, layerRoutes)).pipe(
  Layer.provide(
    PluginLoader.layer(bundledPlugins).pipe(
      // The server's own sink, memoized by reference, whose stored events `threadEventsAfter` reads.
      Layer.provide(RuntimeLayer.layerEventSink),
    ),
  ),
);
