/**
 * What a watcher's own tests import (design §1, "a test calls a handler with an event and a fake
 * API"): `test` declares one, `fake` makes a handler's context, its calls answered by plain functions
 * and its state kept in memory, and `deliver` hands a watcher one event. `pult_watcher_check` runs a
 * watcher's `*.test.ts` files in a child process (`../checkChild.ts`); nothing else runs them.
 */
import * as Schema from "effect/Schema";

import { type Answers, type CallRecord, fake as fakeApi, type Recorder } from "./calls.ts";
import { MonoreGroup, type MonoreRpcs } from "./monore.ts";
import { PultGroup, type PultRpcs } from "./pult.ts";
import type { Bindings, Tool } from "./tool.ts";
import {
  type Context,
  type Event,
  type EventSource,
  isEventSource,
  isOn,
  type State,
  type Watcher,
} from "./watcher.ts";

/** The global through which the check's child collects a test file's tests as it imports it. */
export const TESTS_GLOBAL = "pult/watcher/tests";

/** One test, as `test` declared it. */
export interface Test {
  readonly name: string;
  readonly body: () => Promise<void> | void;
}

/** Declares a test, which passes unless it throws; a watcher's `*.test.ts` file calls it at its top level. */
export const test = (name: string, body: () => Promise<void> | void): void => {
  const tests = (globalThis as Record<symbol, unknown>)[Symbol.for(TESTS_GLOBAL)];
  if (!Array.isArray(tests))
    throw new Error("test() runs only in a watcher's test file, under pult_watcher_check.");
  tests.push({ name, body } satisfies Test);
};

/** A handler's context for a test, with what its handlers did through it. */
export interface Fake<Value = unknown> extends Context<Value> {
  /** Every call made through it, in the order made, `state` calls included, as the record keeps them. */
  readonly calls: ReadonlyArray<CallRecord>;
  /** The state's values by key, as the handlers left them. */
  readonly stored: Readonly<Record<string, Value>>;
}

/**
 * A fake context: each call of `pult` and `monore` answered by its function in `answers`, keyed by
 * the call's name, `"threads.launch"`, acting on nothing; a call with no answer returns nothing if
 * its result may be empty, and throws otherwise. `state` starts from `answers.state`.
 */
export const fake = <Value = unknown>(
  answers: {
    readonly pult?: Answers<PultRpcs>;
    readonly monore?: Answers<MonoreRpcs>;
    readonly state?: Readonly<Record<string, Value>>;
  } = {},
): Fake<Value> => {
  const slots: Array<CallRecord | undefined> = [];
  const recorder: Recorder = {
    start: () => {
      const index = slots.push(undefined) - 1;
      return (entry) => {
        slots[index] = entry;
      };
    },
  };
  const stored: Record<string, Value> = { ...answers.state };
  // As the runtime keeps them: a value as JSON, read back as a copy; an absent one recorded as null.
  const copy = <A>(value: A): A =>
    value === undefined ? value : (JSON.parse(JSON.stringify(value)) as A);
  const call = <A>(name: string, input: unknown, act: () => A): Promise<A> => {
    const record = recorder.start(name);
    const result = act();
    record({ call: name, input, outcome: "success", result: result ?? null });
    return Promise.resolve(result);
  };
  const state: State<Value> = {
    get: (key) =>
      call("state.get", { key }, () => copy(Object.hasOwn(stored, key) ? stored[key] : undefined)),
    set: (key, value) => {
      const json = copy(value) ?? (null as Value);
      return call("state.set", { key, value: json }, () => {
        stored[key] = json;
      });
    },
    delete: (key) =>
      call("state.delete", { key }, () => {
        delete stored[key];
      }),
    values: () => call("state.values", null, () => Object.values(stored).map(copy)),
  };
  return {
    pult: fakeApi("pult", PultGroup, answers.pult ?? {}, recorder),
    monore: fakeApi("monore", MonoreGroup, answers.monore ?? {}, recorder),
    state,
    get calls() {
      return slots.filter((entry) => entry !== undefined);
    },
    stored,
  };
};

let delivered = 0;

/**
 * Hands `watcher` one event of `source` with `data`, to each of its handlers on that source and filter,
 * with `context`; `event` sets the envelope's other fields. Throws what a handler throws, or when none
 * is on it. An inline tool's handler is called as a thread's call is, answering its result or `{}`.
 */
export function deliver<Data, Value>(
  watcher: Watcher,
  source: Tool<Data, never>,
  data: Data,
  context: Context<Value>,
  event?: Partial<Omit<Event<Data>, "type" | "data">>,
): Promise<Bindings>;
export function deliver<Data, Value>(
  watcher: Watcher,
  source: EventSource<Data>,
  data: Data,
  context: Context<Value>,
  event?: Partial<Omit<Event<Data>, "type" | "data">>,
): Promise<void>;
export async function deliver(
  watcher: Watcher,
  source: EventSource<unknown> | Tool<unknown, never>,
  data: unknown,
  context: Context<unknown>,
  event: Partial<Omit<Event<unknown>, "type" | "data">> = {},
): Promise<Bindings | void> {
  const key = (each: EventSource<unknown> | Tool<unknown, never>) =>
    isEventSource(each)
      ? `${each.type} ${JSON.stringify(each.filter ?? null)}`
      : `tool ${each.name}`;
  const handlers = watcher.handlers.filter(
    (each) => isOn(each) && key(each.source) === key(source),
  );
  if (handlers.length === 0) throw new Error(`The watcher has no handler on ${key(source)}.`);
  if (!isEventSource(source) && handlers.length > 1)
    throw new Error(
      `The tool ${source.name} has ${handlers.length} handlers, a version the runtime refuses.`,
    );
  const full: Event<unknown> = {
    id: `test-${++delivered}`,
    source: "test",
    subject: "",
    // oxlint-disable-next-line effecttsgo/global-date -- a watcher's test runs outside any Effect.
    time: new Date().toISOString(),
    ...event,
    type: isEventSource(source) ? source.type : `pult.tool.${source.name}`,
    data: isEventSource(source) ? data : toolData(source, data),
  };
  if (isEventSource(source)) {
    for (const each of handlers) await each.handler(full, context);
    return;
  }
  // As the runtime answers a thread: the return as JSON, which must be an object.
  const returned: unknown = (await handlers[0]!.handler(full, context)) ?? {};
  const result: unknown = JSON.parse(JSON.stringify(returned) ?? "null");
  if (typeof result !== "object" || result === null || Array.isArray(result))
    throw new Error("Its return is no JSON object, which a tool's result must be.");
  return result as Bindings;
}

/** Each tool's check of its call's data, made once: the input and the bound, by their shapes. */
const decoders = new WeakMap<Tool<unknown, never>, (data: unknown) => unknown>();

/** A tool call's data as the runtime checks it, keys an unshaped bound adds kept. */
const toolData = (tool: Tool<unknown, never>, data: unknown): unknown => {
  let decode = decoders.get(tool);
  if (decode === undefined) {
    const shape = Schema.Struct({ ...tool.input.fields, ...tool.boundShape?.fields });
    decode = Schema.decodeUnknownSync(
      Schema.toCodecJson(shape) as unknown as Schema.Codec<unknown, unknown>,
    );
    decoders.set(tool, decode);
  }
  return { ...(data as object), ...(decode(data) as object) };
};
