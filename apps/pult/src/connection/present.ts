import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  presentConnectionState,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ShellEnvironment } from "./connection.ts";

/** An environment as the shell shows it, from its registry entry and its supervisor's state. */
export function present(
  entry: ConnectionCatalogEntry,
  state: SupervisorConnectionState,
): ShellEnvironment {
  // The primary's target carries its address; a bearer environment's profile does.
  const address =
    entry.target._tag === "PrimaryConnectionTarget"
      ? entry.target
      : Option.getOrUndefined(Option.filter(entry.profile, Schema.is(BearerConnectionProfile)));
  const base = {
    environmentId: entry.target.environmentId,
    label: entry.target.label,
    httpBaseUrl: address?.httpBaseUrl ?? "",
    wsBaseUrl: address?.wsBaseUrl ?? "",
  };
  const connection = presentConnectionState(state);
  // An unsupported server blocks the supervisor; the registry then switches
  // the entry off and keeps the verdict there (pult-extension's `presentation.ts`).
  if (!entry.enabled || connection.phase === "unsupported") {
    const reason =
      entry.unsupportedReason ??
      connection.error ??
      `${entry.target.label} does not support this Pult.`;
    return {
      ...base,
      phase: "blocked",
      error: `${reason} Disconnect, then connect again after the update.`,
    };
  }
  const phase = (
    {
      connected: "ready",
      available: "connecting",
      connecting: "connecting",
      reconnecting: "reconnecting",
      offline: "offline",
      error: "blocked",
    } as const
  )[connection.phase];
  // The app's own server is no pairing: the app hands the page its bearer at each connect.
  const cause =
    entry.target._tag === "PrimaryConnectionTarget" ? undefined : state.lastFailure?.failureCause;
  // A pairing unused for 30 days, or revoked (`pult/decisions`, `pairing-lifetime`).
  const ended =
    cause === "session_expired"
      ? "has ended"
      : cause === "session_revoked"
        ? "was revoked"
        : undefined;
  const error =
    connection.error !== null && ended !== undefined
      ? `The pairing with ${base.label} ${ended}. Retry cannot bring it back: make a new link on that machine (Pair Device, or \`t3 pair\`) and give it to Connect to Environment here.`
      : connection.error;
  return { ...base, phase, error };
}
