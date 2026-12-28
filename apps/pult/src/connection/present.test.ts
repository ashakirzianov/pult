// Run with `node --test src/connection/present.test.ts`.
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionProfile,
  BearerConnectionTarget,
  ConnectionBlockedError,
  type ConnectionCatalogEntry,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";

import { present } from "./present.ts";

const server = {
  environmentId: EnvironmentId.make("env-a"),
  label: "Mac mini",
  httpBaseUrl: "http://192.168.1.114:3773/",
  wsBaseUrl: "ws://192.168.1.114:3773/",
};
const paired: ConnectionCatalogEntry = {
  target: new BearerConnectionTarget({ ...server, connectionId: "connection-a" }),
  profile: Option.some(new BearerConnectionProfile({ ...server, connectionId: "connection-a" })),
  enabled: true,
};
const own: ConnectionCatalogEntry = {
  target: new PrimaryConnectionTarget(server),
  profile: Option.none(),
  enabled: true,
};

NodeTest.test("a pairing that ended says so and what to do, the app's own server aside", () => {
  const error = (
    entry: ConnectionCatalogEntry,
    failureCause: "session_expired" | "session_revoked",
  ) =>
    present(entry, {
      ...AVAILABLE_CONNECTION_STATE,
      phase: "blocked",
      lastFailure: new ConnectionBlockedError({
        reason: "authentication",
        detail: "The environment session is over.",
        failureCause,
      }),
    }).error;

  NodeAssert.equal(
    error(paired, "session_expired"),
    "The pairing with Mac mini has ended. Retry cannot bring it back: make a new link on that machine (Pair Device, or `t3 pair`) and give it to Connect to Environment here.",
  );
  NodeAssert.equal(
    error(paired, "session_revoked"),
    "The pairing with Mac mini was revoked. Retry cannot bring it back: make a new link on that machine (Pair Device, or `t3 pair`) and give it to Connect to Environment here.",
  );
  NodeAssert.equal(error(own, "session_expired"), "The environment session is over.");
});
