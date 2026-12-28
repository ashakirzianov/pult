/** What a watcher declares: `watcher`, `on`, an event and its sources (see `./index.ts`). */
import type * as Duration from "effect/Duration";
import type * as Schema from "effect/Schema";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSchema from "effect/rpc/RpcSchema";

import type { Api } from "./api.ts";
import type { MonoreRpcs } from "./monore.ts";
import type { PultRpcs } from "./pult.ts";
import type { Bindings, Tool } from "./tool.ts";

const WATCHER = Symbol.for("pult/watcher/Watcher");
const ON = Symbol.for("pult/watcher/On");
const SOURCE = Symbol.for("pult/watcher/EventSource");

/**
 * An event as a handler receives it, in CloudEvents' names with no claim to conform: `id` unique
 * per source, `source` the extension and its environment, `type` the declared event
 * (`pult.watchers.failed`), `subject` what it is about, `time` an ISO instant, `data` its payload.
 */
export interface Event<Data> {
  readonly id: string;
  readonly source: string;
  readonly type: string;
  readonly subject: string;
  readonly time: string;
  readonly data: Data;
}

/** One event source of an extension with the watcher's filter: what `on` subscribes to. */
export interface EventSource<Data> {
  readonly [SOURCE]: true;
  /** `<extension>.<tag>`, the event's `type`. */
  readonly type: string;
  /** The filter as given; the runtime checks it against the source's payload when it loads the watcher. */
  readonly filter: unknown;
  /** Never set: what the event's `data` is. */
  readonly "~data"?: Data;
}

/** A map from a string key to a JSON value, the watcher's own, kept between its handlers' calls. */
export interface State<Value = unknown> {
  readonly get: (key: string) => Promise<Value | undefined>;
  readonly set: (key: string, value: Value) => Promise<void>;
  readonly delete: (key: string) => Promise<void>;
  readonly values: () => Promise<ReadonlyArray<Value>>;
}

/**
 * What a handler receives beside its event: one API object per extension and its state. `Value` is
 * the watcher's own type for its state's values, unchecked at run time.
 */
export interface Context<Value = unknown> {
  readonly pult: Api<PultRpcs>;
  readonly monore: Api<MonoreRpcs>;
  readonly state: State<Value>;
}

export type Handler<Data, Value = unknown> = (
  event: Event<Data>,
  context: Context<Value>,
) => Promise<void> | void;

/** A handler on an inline tool's call: the JSON object it returns is the tool's result, `{}` where it returns none. */
export type ToolHandler<Data, Value = unknown> = (
  event: Event<Data>,
  context: Context<Value>,
) => Promise<Bindings | void> | Bindings | void;

/** One handler on one event, or on one inline tool's calls. */
export interface On {
  readonly [ON]: true;
  readonly source: EventSource<unknown> | Tool<unknown, never>;
  /** Called with the event's data as its source decoded it and the watcher's state, as `on` typed them. */
  readonly handler: (event: Event<unknown>, context: Context<unknown>) => unknown;
}

export interface Options {
  /** How long a handler may run before it is ended: `"5 minutes"`, 60 seconds where unset. */
  readonly deadline?: Duration.Input;
}

/** A watcher, the default export of its `main.ts`. Its name is its folder's, `<name>.watcher`. */
export interface Watcher {
  readonly [WATCHER]: true;
  readonly options: Options;
  readonly handlers: ReadonlyArray<On>;
}

export function on<Data, Value = unknown>(
  source: Tool<Data, never>,
  handler: ToolHandler<Data, Value>,
): On;
export function on<Data, Value = unknown>(
  source: EventSource<Data>,
  handler: Handler<Data, Value>,
): On;
export function on(
  source: EventSource<unknown> | Tool<unknown, never>,
  handler: ToolHandler<never, unknown> | Handler<never, unknown>,
): On {
  return { [ON]: true, source, handler: handler as unknown as On["handler"] };
}

export function watcher(handlers: ReadonlyArray<On>): Watcher;
export function watcher(options: Options, handlers: ReadonlyArray<On>): Watcher;
export function watcher(first: Options | ReadonlyArray<On>, second?: ReadonlyArray<On>): Watcher {
  return Array.isArray(first)
    ? { [WATCHER]: true, options: {}, handlers: first }
    : { [WATCHER]: true, options: first as Options, handlers: second ?? [] };
}

export const isWatcher = (value: unknown): value is Watcher =>
  typeof value === "object" && value !== null && WATCHER in value;

export const isOn = (value: unknown): value is On =>
  typeof value === "object" && value !== null && ON in value;

export const isEventSource = (value: unknown): value is EventSource<unknown> =>
  typeof value === "object" && value !== null && SOURCE in value;

/** The names at one level of an extension's sources: the segment of each tag after `Prefix`. */
type Names<Tag extends string, Prefix extends string> = Tag extends `${Prefix}${infer Rest}`
  ? Rest extends `${infer Head}.${string}`
    ? Head
    : Rest
  : never;

/** A stream RPC of the group: an event source. */
type Streams<Rpcs extends Rpc.Any> = Rpcs extends Rpc.Any
  ? [Rpc.SuccessSchema<Rpcs>] extends [RpcSchema.Stream<Schema.Top, Schema.Top>]
    ? Rpcs
    : never
  : never;

/** An extension's event sources, as `on` names them: a dotted tag, `watchers.failed`, is `pult.watchers.failed(filter)`. */
export type Sources<Rpcs extends Rpc.Any, Prefix extends string = ""> = {
  readonly [Name in Names<Streams<Rpcs>["_tag"], Prefix>]: [
    Rpc.ExtractTag<Streams<Rpcs>, `${Prefix}${Name}`>,
  ] extends [never]
    ? Sources<Rpcs, `${Prefix}${Name}.`>
    : (
        filter: Rpc.PayloadConstructor<Rpc.ExtractTag<Streams<Rpcs>, `${Prefix}${Name}`>>,
      ) => EventSource<Rpc.SuccessChunk<Rpc.ExtractTag<Streams<Rpcs>, `${Prefix}${Name}`>>>;
};

/** Extension `name`'s event sources, derived from the stream RPCs of its group. */
export const sources = <Rpcs extends Rpc.Any>(
  name: string,
  group: RpcGroup.RpcGroup<Rpcs>,
): Sources<Rpcs> => {
  const root: Record<string, unknown> = Object.create(null);
  for (const rpc of group.requests.values() as Iterable<Rpc.AnyWithProps>) {
    if (!RpcSchema.isStreamSchema(rpc.successSchema)) continue;
    const type = `${name}.${rpc._tag}`;
    const path = rpc._tag.split(".");
    let level = root;
    for (const segment of path.slice(0, -1)) {
      level = (level[segment] ??= Object.create(null)) as Record<string, unknown>;
    }
    level[path[path.length - 1]!] = (filter: unknown): EventSource<unknown> => ({
      [SOURCE]: true,
      type,
      filter,
    });
  }
  return root as Sources<Rpcs>;
};
