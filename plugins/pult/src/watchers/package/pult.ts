/**
 * The Pult extension's part of what a watcher sees: for now its events of the runtime's own, a
 * handler's failure and a failed load (design §1 and §5). Its calls and its other sources join here.
 */
import * as Schema from "effect/Schema";
import { Rpc, RpcGroup } from "effect/rpc";

import { sources } from "./watcher.ts";

/** The event a failure is about, as it was delivered: its `data` as its source encoded it. */
export const Delivered = Schema.Struct({
  id: Schema.String,
  source: Schema.String,
  type: Schema.String,
  subject: Schema.String,
  time: Schema.String,
  data: Schema.Unknown,
});

/** A handler threw, or ran past its deadline. */
export const HandlerFailed = Schema.Struct({
  /** The Star's id. */
  star: Schema.String,
  watcher: Schema.String,
  /** The version that ran, the hash of its files. */
  version: Schema.String,
  kind: Schema.Literals(["threw", "timedOut"]),
  event: Delivered,
  error: Schema.String,
  /** 1 the first time the watcher handled this event, counting each redelivery. */
  attempt: Schema.Number,
});

/** A version of a watcher's files that did not load: the typecheck refused it, its import threw, or it is no watcher. */
export const LoadFailed = Schema.Struct({
  star: Schema.String,
  watcher: Schema.String,
  version: Schema.String,
  error: Schema.String,
  /** The version that keeps running, the last that loaded; null where none ever did. */
  running: Schema.NullOr(Schema.String),
});

/** Which watchers' failures, of the watcher's own Star: one by name, else all of them. */
const Failures = { watcher: Schema.optional(Schema.String) };

const PultGroup = RpcGroup.make(
  Rpc.make("watchers.failed", { payload: Failures, success: HandlerFailed, stream: true }),
  Rpc.make("watchers.loadFailed", { payload: Failures, success: LoadFailed, stream: true }),
);

export const pult = sources("pult", PultGroup);
