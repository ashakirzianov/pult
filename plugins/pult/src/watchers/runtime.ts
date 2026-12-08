/**
 * The watcher runtime (design §1, §5, §6): a bundle Star's `<name>.watcher/main.ts`, with its `lib/`, read on a change
 * after 2 s of quiet (10 min at the latest), loaded as a hashed, typechecked copy, the last good one
 * kept; each `on` a subscription from its cursor, its handler run under the watcher's lock and deadline.
 */
import {
  Cause,
  DateTime,
  Digest,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Path,
  Queue,
  type Rpc,
  type RpcGroup,
  RpcSchema,
  Schema,
  Semaphore,
  ServerConfig,
  ServerEnvironment,
  Stream,
  WorkspaceEntries,
} from "../host.ts";
import type { Star, Stars } from "../stars/stars.ts";
import type { CallRecord, Recorder } from "./derive/api.ts";
import { CallError, NotFound, Refused } from "./package/api.ts";
import * as Package from "./package/index.ts";
import { HandlerFailed, LoadFailed, Missed, PultGroup } from "./package/pult.ts";
import { isTool } from "./package/tool.ts";
import {
  type Event,
  isEventSource,
  isOn,
  isWatcher,
  type On,
  type Watcher,
} from "./package/watcher.ts";
import {
  appendFailure,
  asJson,
  type Delivered,
  type Outcome,
  readFailures,
  type RecordEntry,
  type WatcherFiles,
  watcherFiles,
} from "./store.ts";
import * as Toolchain from "./toolchain.ts";
import { typecheck } from "./typecheck.ts";
import {
  copyVersion,
  entryOf,
  find,
  type Found,
  LIB,
  PACKAGE_GLOBAL,
  versionOf,
  writePackageShim,
} from "./versions.ts";

/** The watch's backstop: the watchers are read again this long after the last read at most. */
const BACKSTOP_MS = 10 * 60_000;
/** A change is read once the watch has told of none for this long, so a watcher written file by file loads once. */
const QUIET_MS = 2_000;
/** A handler's deadline where its watcher sets none, and the longest a version's import may take. */
const DEFAULT_DEADLINE = Duration.seconds(60);
/** A subscription whose source ended or failed subscribes again from its cursor after this. */
const RESUBSCRIBE = Duration.seconds(5);

/** The failure events' types: a failure while handling one raises no further event. */
export const HANDLER_FAILED = "pult.watchers.failed";
export const LOAD_FAILED = "pult.watchers.loadFailed";
export const MISSED = "pult.watchers.missed";
/** A failures subscription's start where its Star has raised none: no failure's id, so all later ones are after it. */
const NO_FAILURE = "none";
const FAILURES: ReadonlySet<string> = new Set([HANDLER_FAILED, LOAD_FAILED, MISSED]);

/**
 * A source could not resume a subscription from its cursor, the events after it lost: the runtime
 * raises `pult.watchers.missed` naming the subscription, drops its cursor and subscribes from now.
 */
export class CursorLost extends Schema.TaggedError<CursorLost>()("CursorLost", {
  message: Schema.String,
}) {}

/**
 * A position a source passed with nothing to deliver: the subscription's cursor moves to it, with no
 * handler run and no record entry. A source tells its start where it was given no cursor, so "from
 * now" holds once, at a subscription's first subscribe, and a later one resumes from there.
 */
export interface Passed {
  readonly _tag: "Passed";
  readonly id: string;
}
export const passed = (id: string): Passed => ({ _tag: "Passed", id });

/** What a subscription's stream tells: an event to handle, or a position passed. */
export type Told = Delivered | Passed;
/** An inline tool's call is an event of this type, `pult.tool.<name>`, about the calling thread. */
const TOOL_CALL = "pult.tool.";
/** An inline tool's key in the record, before its name, where a subscription's is its source's. */
const TOOL_KEY = "tool ";
/** An inline tool's name, as a provider takes a tool's. */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * An event source a watcher can name in `on`: one stream RPC of an extension's group, whose payload
 * is the watcher's filter and whose element the event's data. `subscribe` streams the Star's events
 * after `cursor`, the `id` of the last one its subscription handled, or from now where there is none.
 */
export interface Source {
  readonly type: string;
  /** A watcher's filter as the source's payload decodes it, and its own check refuses. */
  readonly decodeFilter: Decoder;
  /** An event's encoded data as the source's element decodes it. */
  readonly decodeData: Decoder;
  readonly subscribe: (input: {
    readonly star: Star;
    /** The subscribing watcher's folder in the plugin's state, as its `Caller`'s. */
    readonly directory: string;
    readonly filter: unknown;
    readonly cursor: string | undefined;
  }) => Stream.Stream<Told, CursorLost>;
}

type Decoder = (input: unknown) => Exit.Exit<unknown, unknown>;

const decoder = (schema: Schema.Top): Decoder =>
  Schema.decodeUnknownExit(schema as Schema.Codec<unknown, unknown>);

/** What a source's `subscribe` is given, its filter as the source's payload decoded it. */
export interface Subscribed<Filter> {
  readonly star: Star;
  /** The subscribing watcher's folder in the plugin's state, as its `Caller`'s. */
  readonly directory: string;
  readonly filter: Filter;
  readonly cursor: string | undefined;
}

/**
 * Makes the stream RPC `tag` of extension `name`'s group a source, its events streamed by
 * `subscribe`. `check` refuses, with its reason, a decoded filter the payload's Schema lets through.
 */
export const source = <Rpcs extends Rpc.Any, Filter = unknown>(
  name: string,
  group: RpcGroup.RpcGroup<Rpcs>,
  tag: Rpcs["_tag"],
  subscribe: (input: Subscribed<Filter>) => Stream.Stream<Told, CursorLost>,
  check?: (filter: Filter) => string | undefined,
): Source => {
  const rpc = group.requests.get(tag) as Rpc.AnyWithProps | undefined;
  if (rpc === undefined || !RpcSchema.isStreamSchema(rpc.successSchema))
    throw new Error(`${name}.${tag} is no event source of its group.`);
  const decode = decoder(rpc.payloadSchema);
  return {
    type: `${name}.${tag}`,
    decodeFilter: (input) => {
      const decoded = decode(input);
      if (Exit.isFailure(decoded)) return decoded;
      const refused = check?.(decoded.value as Filter);
      return refused === undefined ? decoded : Exit.fail(refused);
    },
    decodeData: decoder(Schema.toCodecJson(rpc.successSchema.success)),
    subscribe: subscribe as Source["subscribe"],
  };
};

/** An inline tool a running version declares: the shapes a launch and a call are checked by. */
export interface InlineTool {
  readonly name: string;
  readonly description: string;
  readonly input: Schema.Struct<Schema.Struct.Fields>;
  readonly boundShape: Schema.Struct<Schema.Struct.Fields> | undefined;
}

/** A call of an inline tool, as the thread's binding names it; `input` and `bound` as JSON. */
export interface ToolCall {
  readonly star: string;
  readonly watcher: string;
  readonly tool: string;
  readonly threadId: string;
  readonly input: unknown;
  readonly bound: unknown;
}

/** The watcher a handler's calls are made by. */
export interface Caller {
  readonly star: Star;
  readonly watcher: string;
  /** The inline tools of the version the handler runs on, by name. */
  readonly tools: ReadonlyMap<string, InlineTool>;
  /** The event types the version the handler runs on has a handler on, `pult.timers.due`. */
  readonly sources: ReadonlySet<string>;
  /** `watchers/<star id>/<name>` in the plugin's state, where the runtime keeps the watcher's files. */
  readonly directory: string;
  /**
   * The event a failure event of the Star names, `failure` its id, handled again by the watcher that
   * failed it, out of order and leaving its cursor as it is; the call returns once it is queued, and
   * a restart before it runs loses it.
   */
  readonly redeliver: (failure: string) => Effect.Effect<void, NotFound | Refused>;
}

/** The extensions' API objects of a handler's run, each call recorded by `recorder`. */
export type Apis = (caller: Caller, recorder: Recorder) => Omit<Package.Context, "state">;

/** One subscription of a loaded version: its cursor's key, its source, its decoded filter, its handler. */
interface Subscription {
  readonly key: string;
  readonly source: Source;
  readonly filter: unknown;
  readonly handler: On["handler"];
}

/** An inline tool of a loaded version with its handler; `key` names it in the record, as a subscription's would. */
interface LoadedTool extends InlineTool {
  readonly key: string;
  /** A call's data, the input and what the launch bound, as the two shapes decode it. */
  readonly decodeData: Decoder;
  readonly handler: On["handler"];
  readonly answers: true;
}

/** What takes an event: a subscription, or an inline tool, whose return answers the thread. */
interface Taker {
  readonly key: string;
  readonly decodeData: Decoder;
  readonly handler: On["handler"];
  readonly answers: boolean;
}

const takerOf = (subscription: Subscription): Taker => ({
  key: subscription.key,
  decodeData: subscription.source.decodeData,
  handler: subscription.handler,
  answers: false,
});

interface Loaded {
  readonly version: string;
  readonly deadline: Duration.Duration;
  readonly subscriptions: ReadonlyArray<Subscription>;
  readonly tools: ReadonlyMap<string, LoadedTool>;
}

/** A watcher as the runtime keeps it, by `<star id>/<name>`. */
interface Slot {
  /** Its Star as last read, its name changing with the record's. */
  star: Star;
  readonly name: string;
  readonly files: WatcherFiles;
  /** Held by each handler's run and by a change of version: one handler at a time per state. */
  readonly lock: Semaphore.Semaphore;
  running:
    | { readonly loaded: Loaded; readonly fibers: ReadonlyArray<Fiber.Fiber<unknown>> }
    | undefined;
  /** What the last pass asked to run; undefined: nothing. */
  wanted: Loaded | undefined;
  /** A change of version waits on the lock. */
  switching: boolean;
  /** Its folder is gone: the switch to nothing drops its cursors, under the lock. */
  removed: boolean;
  /** Its `<name>.watcher` folder, and whether its head leaves it on, as last read. */
  folder: string;
  enabled: boolean;
  /** The version of its files as last read, when it did not load, and why; null where it loaded or was not tried. */
  refused: { readonly version: string; readonly error: string } | null;
}

/** A watcher as `pult_watcher_list` shows it. */
export interface Listed {
  readonly star: Star;
  readonly name: string;
  readonly folder: string;
  readonly enabled: boolean;
  /** The version running, the hash of its files; null where none is. */
  readonly running: string | null;
  /** Its files' version as last read, when it did not load, and why; null where it loaded or was not tried. */
  readonly refused: { readonly version: string; readonly error: string } | null;
  /** Its files in the plugin's state: `state.json` and `record.jsonl`. */
  readonly state: string;
  readonly record: string;
  /** Its last failure events, oldest first: a handler's, a failed load, a lost cursor. */
  readonly failures: ReadonlyArray<Delivered>;
}

/** How many of a watcher's last failure events `list` gives. */
export const LAST_FAILURES = 5;

/** What the runtime offers the plugin and the units after it. */
export interface Runtime {
  /** One look: the watchers read again after a quiet spell since the watch told of a change or a new bundle Star, on the backstop or on `watchers-off`'s switch, each running what it should. */
  readonly pass: Effect.Effect<void>;
  /**
   * An inline tool's call, answered by the running version's handler under the watcher's lock and
   * deadline: its return as JSON, or why there is none. It has no cursor and is never redelivered.
   */
  readonly call: (call: ToolCall) => Effect.Effect<unknown, string>;
  /** Where the runtime keeps its files: `<stateDir>/plugins/pult/watchers`. */
  readonly directory: string;
  /** The watchers of the Stars' folders as last read, by Star and name, and whether `watchers-off` holds them all. */
  readonly list: Effect.Effect<{ readonly off: boolean; readonly watchers: ReadonlyArray<Listed> }>;
}

/** The calls a handler makes, kept in the order they were made, and refused once its run has ended. */
class Session implements Recorder {
  private readonly slots: Array<CallRecord | undefined> = [];
  private readonly calls: Array<string> = [];
  private closed = false;
  start = (call: string) => {
    this.check(call);
    const index = this.slots.push(undefined) - 1;
    this.calls.push(call);
    return (entry: CallRecord) => {
      this.slots[index] = entry;
    };
  };
  /** Throws once the handler's run has ended: a call may begin, or write, only within it. */
  check(call: string) {
    if (this.closed)
      throw new Error(
        `${call} was called after its handler's run ended, at its deadline or before.`,
      );
  }
  close() {
    this.closed = true;
  }
  /** Every call, one still running when its handler ended as a defect. */
  get entries(): ReadonlyArray<CallRecord> {
    return this.slots.map(
      (entry, index) =>
        entry ?? {
          call: this.calls[index]!,
          input: null,
          outcome: "defect",
          message: "It was still running when its handler's run ended.",
        },
    );
  }
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const isoOf = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const encodeHandlerFailed = Schema.encodeSync(Schema.toCodecJson(HandlerFailed));
const encodeLoadFailed = Schema.encodeSync(Schema.toCodecJson(LoadFailed));
const encodeMissed = Schema.encodeSync(Schema.toCodecJson(Missed));
const isCallError = Schema.is(CallError);
const decodeHandlerFailed = Schema.decodeUnknownExit(Schema.toCodecJson(HandlerFailed));

type Services = FileSystem.FileSystem | Path.Path;

/** The state a handler gets, every call recorded; a value is kept as JSON. */
const stateOf = (
  files: WatcherFiles,
  session: Session,
  run: <A, E>(effect: Effect.Effect<A, E, Services>) => Promise<A>,
): Package.State => {
  const call = async <A>(
    name: string,
    input: unknown,
    act: (values: Record<string, unknown>) => { readonly result: A; readonly write: boolean },
  ) => {
    const record = session.start(name);
    try {
      const values = await run(files.readState);
      const { result, write } = act(values);
      // The next handler may hold the state once this one's deadline passed.
      if (write) {
        session.check(name);
        await run(files.writeState(values));
      }
      record({
        call: name,
        input,
        outcome: "success",
        result: result === undefined ? null : result,
      });
      return result;
    } catch (error) {
      record({ call: name, input, outcome: "defect", message: messageOf(error) });
      throw error;
    }
  };
  return {
    get: (key) =>
      call("state.get", { key }, (values) => ({
        result: Object.hasOwn(values, key) ? values[key] : undefined,
        write: false,
      })),
    set: async (key, value) => {
      const json: unknown = JSON.parse(JSON.stringify(value) ?? "null");
      await call("state.set", { key, value: json }, (values) => {
        values[key] = json;
        return { result: undefined, write: true };
      });
    },
    delete: async (key) => {
      await call("state.delete", { key }, (values) => {
        const had = Object.hasOwn(values, key);
        delete values[key];
        return { result: undefined, write: had };
      });
    },
    values: () =>
      call("state.values", null, (values) => ({ result: Object.values(values), write: false })),
  };
};

export const make = Effect.fn("Watchers.make")(function* (
  stars: Pick<Stars, "list">,
  sources: ReadonlyArray<Source>,
  apis: Apis,
  /** Told the inline tools of each version as it starts to run. */
  running: (star: Star, watcher: string, tools: ReadonlyArray<InlineTool>) => Effect.Effect<void>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const entries = yield* WorkspaceEntries.WorkspaceEntries;
  const scope = yield* Effect.scope;
  const services = yield* Effect.context<Services | Digest.Digest>();
  const run = <A, E>(effect: Effect.Effect<A, E, Services>) =>
    Effect.runPromiseWith(services)(effect);

  const pluginDir = path.join(config.stateDir, "plugins", "pult");
  const directory = path.join(pluginDir, "watchers");
  const versionsDir = path.join(directory, "versions");
  const offFile = path.join(pluginDir, "watchers-off");
  const origin = `pult@${yield* environment.getEnvironmentId}`;

  // Before any watcher is imported: `@pult/watcher` above the versions hands a watcher this module.
  (globalThis as Record<symbol, unknown>)[Symbol.for(PACKAGE_GLOBAL)] = Package;
  yield* writePackageShim(directory, Object.keys(Package));

  let compiler: Toolchain.Toolchain | undefined;
  /** Versions refused by this server, by `<star id>/<name> <version>`, each with why. */
  const refused = new Map<string, string>();
  const slots = new Map<string, Slot>();
  /** Bundle Stars' roots the watch covers, each with its fiber. */
  const watched = new Map<string, Fiber.Fiber<unknown>>();
  let stale = true;
  let changedAt = 0;
  let readAt: number | undefined;
  let wasOff: boolean | undefined;
  let counter = 0;

  const now = Effect.map(DateTime.now, DateTime.toEpochMillis);
  const newId = Effect.map(now, (at) => `${at.toString(36)}-${(counter++).toString(36)}`);

  const watch = (root: string) =>
    entries.watch({ cwd: root }).pipe(
      Stream.runForEach((batch) =>
        Effect.flatMap(now, (at) =>
          Effect.sync(() => {
            if (
              batch.truncated ||
              batch.changes.some((change) => {
                const top = change.path.split("/")[0];
                return top === LIB || top?.endsWith(".watcher");
              })
            ) {
              stale = true;
              changedAt = at;
            }
          }),
        ),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("The watch of a Star's watchers failed.", { root, cause }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          watched.delete(root);
          stale = true;
        }),
      ),
      Effect.forkIn(scope),
    );

  const failuresFile = (star: Star) => path.join(directory, star.id, "failures.jsonl");
  /** The failures sources' subscriptions, each told of a failure once it is in its Star's file. */
  const raised = new Set<(starId: string, event: Delivered) => void>();

  /** Raises a failure event: appended to the Star's failures, where the failures source finds it. */
  const raise = Effect.fn("Watchers.raise")(function* (
    star: Star,
    type: typeof HANDLER_FAILED | typeof LOAD_FAILED | typeof MISSED,
    subject: string,
    data: unknown,
  ) {
    const at = yield* now;
    const event: Delivered = {
      id: yield* newId,
      source: origin,
      type,
      subject,
      time: isoOf(at),
      data,
    };
    yield* appendFailure(failuresFile(star), event);
    for (const tell of raised) tell(star.id, event);
    yield* Effect.logWarning("A watcher failed.", {
      starId: star.id,
      watcher: subject,
      type,
      data,
    });
  });

  /**
   * A failure type's source: the Star's failures after the cursor, from its file, then each as it is
   * raised; a cursor the file no longer holds, trimmed away, gives all the file keeps. With no cursor
   * its start is the file's last failure, or one no failure has where it holds none.
   */
  const failures = (tag: "watchers.failed" | "watchers.loadFailed" | "watchers.missed") =>
    source(
      "pult",
      PultGroup,
      tag,
      ({ star, filter, cursor }: Subscribed<{ readonly watcher?: string }>) =>
        Stream.callback<Told>((queue) =>
          Effect.gen(function* () {
            const type = `pult.${tag}`;
            const wanted = (event: Delivered) =>
              event.type === type &&
              (filter.watcher === undefined || event.subject === filter.watcher);
            // Told before the file is read, so none raised meanwhile is lost; offered after it.
            let early: Array<Delivered> | undefined = [];
            const tell = (starId: string, event: Delivered) => {
              if (starId !== star.id || !wanted(event)) return;
              if (early === undefined) Queue.offerUnsafe(queue, event);
              else early.push(event);
            };
            yield* Effect.acquireRelease(
              Effect.sync(() => raised.add(tell)),
              () => Effect.sync(() => raised.delete(tell)),
            );
            const all = yield* readFailures(failuresFile(star));
            if (cursor === undefined)
              Queue.offerUnsafe(queue, passed(all.at(-1)?.id ?? NO_FAILURE));
            const past =
              cursor === undefined
                ? []
                : all.slice(all.findIndex((event) => event.id === cursor) + 1).filter(wanted);
            // One raised meanwhile is in the file, so it is past with a cursor and before the start without.
            const read = new Set(all.map((event) => event.id));
            for (const event of [...past, ...early.filter((event) => !read.has(event.id))])
              Queue.offerUnsafe(queue, event);
            early = undefined;
          }).pipe(Effect.orDie, Effect.provide(services)),
        ),
    );

  const byType = new Map(
    [
      ...sources,
      failures("watchers.failed"),
      failures("watchers.loadFailed"),
      failures("watchers.missed"),
    ].map((each) => [each.type, each]),
  );

  /** Why an inline tool cannot be declared beside `tools`, the version's others; undefined where it can. */
  const toolRefusal = (
    tool: InlineTool,
    tools: ReadonlyMap<string, LoadedTool>,
  ): string | undefined => {
    if (typeof tool.name !== "string" || !TOOL_NAME.test(tool.name))
      return `${String(tool.name)} is no tool name: 1 to 64 letters, digits, _ or -.`;
    if (tools.has(tool.name)) return `${tool.name} has a handler already.`;
    if (typeof tool.description !== "string" || tool.description.trim() === "")
      return `${tool.name} has no description.`;
    if (!Schema.isSchema(tool.input) || !("fields" in tool.input))
      return `${tool.name}'s input is no Schema.Struct.`;
    if (tool.boundShape === undefined) return undefined;
    if (!Schema.isSchema(tool.boundShape) || !("fields" in tool.boundShape))
      return `${tool.name}'s bound is no Schema.Struct.`;
    const both = Object.keys(tool.boundShape.fields).filter((key) =>
      Object.hasOwn(tool.input.fields, key),
    );
    return both.length === 0
      ? undefined
      : `${tool.name} names ${both.join(", ")} in both its input and its bound.`;
  };

  /** Checks a version's module and makes its subscriptions; a string says why it is no watcher. */
  const admit = (version: string, exported: unknown): Loaded | string => {
    if (!isWatcher(exported))
      return "main.ts's default export is not a watcher: export default watcher([...]).";
    const watcher: Watcher = exported;
    const deadline =
      watcher.options.deadline === undefined
        ? Option.some(DEFAULT_DEADLINE)
        : Duration.fromInput(watcher.options.deadline);
    if (Option.isNone(deadline))
      return `Its deadline, ${String(watcher.options.deadline)}, is no duration.`;
    const subscriptions: Array<Subscription> = [];
    const tools = new Map<string, LoadedTool>();
    const keys = new Map<string, number>();
    for (const [index, on] of watcher.handlers.entries()) {
      if (isOn(on) && isTool(on.source)) {
        const tool = on.source;
        const refusal = toolRefusal(tool, tools);
        if (refusal !== undefined) return `Its handler ${index + 1}'s tool ${refusal}`;
        const shaped = decoder(
          Schema.toCodecJson(Schema.Struct({ ...tool.input.fields, ...tool.boundShape?.fields })),
        );
        tools.set(tool.name, {
          name: tool.name,
          description: tool.description,
          input: tool.input,
          boundShape: tool.boundShape,
          key: `${TOOL_KEY}${tool.name}`,
          // What a launch bound to a tool with no shape passes as it came, beside the decoded input.
          decodeData: (data) =>
            Exit.map(shaped(data), (decoded) => ({ ...(data as object), ...(decoded as object) })),
          handler: on.handler,
          answers: true,
        });
        continue;
      }
      if (!isOn(on) || !isEventSource(on.source))
        return `Its handler ${index + 1} is not made by on(source, handler).`;
      const found = byType.get(on.source.type);
      if (found === undefined)
        return `Its handler ${index + 1} is on ${on.source.type}, which no extension of this server sends.`;
      const filter = found.decodeFilter(on.source.filter);
      if (filter._tag === "Failure")
        return `Its handler ${index + 1}'s filter of ${on.source.type} is refused: ${messageOf(Cause.squash(filter.cause))}`;
      const base = `${on.source.type} ${JSON.stringify(on.source.filter ?? null)}`;
      const seen = keys.get(base) ?? 0;
      keys.set(base, seen + 1);
      subscriptions.push({
        key: seen === 0 ? base : `${base} #${seen + 1}`,
        source: found,
        filter: filter.value,
        handler: on.handler,
      });
    }
    return { version, deadline: deadline.value, subscriptions, tools };
  };

  /** Imports the watcher `name`'s version from its folder; `check` typechecks it first. */
  const load = Effect.fn("Watchers.load")(function* (
    name: string,
    version: string,
    check: boolean,
  ) {
    const folder = path.join(versionsDir, version);
    const entry = yield* entryOf(folder, name);
    if (check) {
      if (compiler === undefined) {
        const toolchain = yield* Effect.result(Toolchain.load());
        if (toolchain._tag === "Failure")
          return `The typecheck could not run: ${toolchain.failure.message}`;
        compiler = toolchain.success;
      }
      const diagnostics = typecheck(compiler, folder, path.dirname(path.join(folder, entry)));
      if (diagnostics !== "") return `It does not typecheck:\n${diagnostics}`;
    }
    const url = yield* path.toFileUrl(path.join(folder, entry));
    // A top-level await that never settles would hold every later pass.
    const imported = yield* Effect.tryPromise({
      try: () => import(/* @vite-ignore */ url.href) as Promise<{ readonly default?: unknown }>,
      catch: messageOf,
    }).pipe(Effect.timeoutOption(DEFAULT_DEADLINE), Effect.result);
    if (imported._tag === "Failure") return `Its import threw: ${imported.failure}`;
    if (Option.isNone(imported.success))
      return `Its import did not finish within ${Duration.format(DEFAULT_DEADLINE)}.`;
    return admit(version, imported.success.value.default);
  });

  /** What a found watcher should run: its files' version, else its last good one, raising a failed load once per version. */
  const resolve = Effect.fn("Watchers.resolve")(function* (star: Star, found: Found, slot: Slot) {
    const version = yield* versionOf(star.id, found);
    if (slot.wanted?.version === version) {
      slot.refused = null;
      return slot.wanted;
    }
    const state = yield* slot.files.readLoad;
    // The last good version loads unchecked. A refused one is checked again only by a new server,
    // whose sources or package may let it load; its failed load is raised once all the same.
    const key = `${slot.star.id}/${slot.name} ${version}`;
    const loaded =
      refused.get(key) ??
      (state.good === version
        ? yield* load(found.name, version, false)
        : yield* Effect.flatMap(copyVersion(versionsDir, version, found.files), () =>
            load(found.name, version, true),
          ));
    if (typeof loaded !== "string") {
      slot.refused = null;
      if (state.good !== version) yield* slot.files.writeLoad({ ...state, good: version });
      return loaded;
    }
    refused.set(key, loaded);
    slot.refused = { version, error: loaded };
    const good =
      state.good === null || state.good === version
        ? undefined
        : slot.wanted?.version === state.good
          ? slot.wanted
          : yield* load(found.name, state.good, false);
    const running = good === undefined || typeof good === "string" ? null : good.version;
    if (state.failed !== version) {
      yield* slot.files.writeLoad({
        good: state.good === version ? null : state.good,
        failed: version,
      });
      yield* raise(
        star,
        LOAD_FAILED,
        found.name,
        encodeLoadFailed({ star: star.id, watcher: found.name, version, error: loaded, running }),
      );
    }
    return running === null ? undefined : (good as Loaded);
  });

  /** The subscription's cursor at `id`, under its slot's lock as its handlers' are. */
  const moveCursor = Effect.fn("Watchers.moveCursor")(function* (
    slot: Slot,
    subscription: { readonly key: string },
    id: string,
  ) {
    const cursors = yield* Effect.orElseSucceed(slot.files.readCursors, () => ({}));
    yield* slot.files.writeCursors({ ...cursors, [subscription.key]: id });
  });

  /**
   * One event through its taker's handler, under the watcher's lock: the record, the failure event,
   * then the cursor, which a redelivery and a tool's call leave. Answers how it ended, and a tool's
   * result, the handler's return as JSON.
   */
  const handle = Effect.fn("Watchers.handle")(function* (
    slot: Slot,
    loaded: Loaded,
    taker: Taker,
    delivered: Delivered,
    cursor = true,
  ) {
    const started = yield* now;
    const session = new Session();
    const decoded = taker.decodeData(delivered.data);
    let outcome: Outcome;
    let error: string | undefined;
    let result: unknown;
    if (decoded._tag === "Failure") {
      outcome = "refused";
      error = `Its data does not match ${delivered.type}: ${messageOf(Cause.squash(decoded.cause))}`;
    } else {
      const event: Event<unknown> = { ...delivered, data: decoded.value };
      const caller: Caller = {
        star: slot.star,
        watcher: slot.name,
        tools: loaded.tools,
        sources: new Set(loaded.subscriptions.map((each) => each.source.type)),
        directory: slot.files.dir,
        redeliver: redeliver(slot.star),
      };
      const context: Package.Context = {
        ...apis(caller, session),
        state: stateOf(slot.files, session, run),
      };
      const ran = yield* Effect.tryPromise({
        try: async () => taker.handler(event, context),
        catch: messageOf,
      }).pipe(Effect.timeoutOption(loaded.deadline), Effect.result);
      session.close();
      if (ran._tag === "Failure") {
        outcome = "threw";
        error = ran.failure;
      } else if (Option.isNone(ran.success)) {
        outcome = "timedOut";
        error = `It ran past its deadline, ${Duration.format(loaded.deadline)}.`;
      } else if (taker.answers) {
        // MCP takes a tool's structured result as an object only: nothing returned answers `{}`.
        const json = yield* Effect.exit(asJson(ran.success.value ?? {}));
        if (Exit.isFailure(json)) {
          outcome = "threw";
          error = `Its return is no JSON: ${messageOf(Cause.squash(json.cause))}`;
        } else if (
          typeof json.value !== "object" ||
          json.value === null ||
          Array.isArray(json.value)
        ) {
          outcome = "threw";
          error = "Its return is no JSON object, which a tool's result must be.";
        } else {
          outcome = "returned";
          result = json.value;
        }
      } else outcome = "returned";
    }
    const ended = yield* now;
    // Past the handler, nothing fails the subscription, which would run it again from the cursor.
    const logged = (what: string) =>
      Effect.catchCause((cause) =>
        Effect.logWarning(what, { starId: slot.star.id, watcher: slot.name, cause }),
      );
    const attempt =
      outcome === "threw" || outcome === "timedOut"
        ? (yield* Effect.orElseSucceed(slot.files.readRecord, () => [])).filter(
            (entry) =>
              entry.subscription === taker.key &&
              entry.event.source === delivered.source &&
              entry.event.id === delivered.id,
          ).length + 1
        : 0;
    const entry: RecordEntry = {
      event: delivered,
      subscription: taker.key,
      version: loaded.version,
      outcome,
      ...(error === undefined ? {} : { error }),
      ...(taker.answers && outcome === "returned" ? { result } : {}),
      calls: session.entries,
      started: isoOf(started),
      ended: isoOf(ended),
    };
    yield* slot.files.append(entry).pipe(logged("Could not add to a watcher's record."));
    if (outcome === "refused")
      yield* Effect.logWarning("An event's data did not match its source's definition.", {
        type: delivered.type,
        error,
      });
    if ((outcome === "threw" || outcome === "timedOut") && !FAILURES.has(delivered.type))
      yield* raise(
        slot.star,
        HANDLER_FAILED,
        slot.name,
        encodeHandlerFailed({
          star: slot.star.id,
          watcher: slot.name,
          version: loaded.version,
          kind: outcome,
          event: delivered,
          error: error ?? "",
          attempt,
        }),
      ).pipe(logged("Could not raise a watcher's failure."));
    if (cursor) yield* moveCursor(slot, taker, delivered.id);
    return { outcome, error, result };
  });

  /** `Caller.redeliver` for the watchers of `star`: the failed event to its watcher's subscription that took it, by the record. */
  const redeliver =
    (star: Star) =>
    (failure: string): Effect.Effect<void, NotFound | Refused> =>
      Effect.gen(function* () {
        const call = "pult.events.redeliver";
        const raised = (yield* readFailures(failuresFile(star))).findLast(
          (event) => event.id === failure && event.type === HANDLER_FAILED,
        );
        if (raised === undefined)
          return yield* new NotFound({
            call,
            message: `The Star has no handler's failure event "${failure}" among its last 1,000.`,
          });
        const decoded = decodeHandlerFailed(raised.data);
        if (decoded._tag === "Failure")
          return yield* new Refused({
            call,
            message: `The failure event "${failure}" does not match ${HANDLER_FAILED}.`,
          });
        const { watcher, event, version, kind, error } = decoded.value;
        const slot = slots.get(`${star.id}/${watcher}`);
        if (slot?.running === undefined)
          return yield* new Refused({ call, message: `The watcher ${watcher} is not running.` });
        // The failure names its event, not the subscription that took it: the record's failed run
        // of that event by its version, kind and error does, unless two of its subscriptions failed so.
        const takers = new Set(
          (yield* slot.files.readRecord)
            .filter(
              (entry) =>
                entry.event.source === event.source &&
                entry.event.id === event.id &&
                entry.version === version &&
                entry.outcome === kind &&
                (entry.error ?? "") === error,
            )
            .map((entry) => entry.subscription),
        );
        const [key] = takers;
        if (key !== undefined && key.startsWith(TOOL_KEY))
          return yield* new Refused({
            call,
            message: "An inline tool's call is never redelivered.",
          });
        if (key === undefined || takers.size > 1)
          return yield* new Refused({
            call,
            message:
              key === undefined
                ? `The watcher ${watcher}'s record no longer holds the failed run.`
                : `More than one of the watcher ${watcher}'s subscriptions failed so on the event; which to run again is not known.`,
          });
        if (!slot.running.loaded.subscriptions.some((each) => each.key === key))
          return yield* new Refused({
            call,
            message: `The watcher ${watcher}'s running version has no subscription ${key}.`,
          });
        // The version is read under the lock: one switched to meanwhile runs it, and a watcher
        // stopped meanwhile drops it.
        yield* slot.lock
          .withPermits(1)(
            Effect.gen(function* () {
              const running = slot.running;
              const subscription = running?.loaded.subscriptions.find((each) => each.key === key);
              if (running === undefined || subscription === undefined)
                return yield* Effect.logWarning(
                  "A redelivered event's watcher stopped before it ran; it is dropped.",
                  { starId: star.id, watcher, failure },
                );
              yield* handle(slot, running.loaded, takerOf(subscription), event, false);
            }),
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not redeliver a watcher's event.", {
                starId: star.id,
                watcher,
                cause,
              }),
            ),
            Effect.forkIn(scope),
          );
      }).pipe(
        Effect.mapError((error) =>
          isCallError(error)
            ? error
            : new Refused({ call: "pult.events.redeliver", message: messageOf(error) }),
        ),
        Effect.provide(services),
      );

  /** `Runtime.call`: the call as an event to the running version's tool, under the watcher's lock. */
  const call = (request: ToolCall): Effect.Effect<unknown, string> =>
    Effect.gen(function* () {
      const slot = slots.get(`${request.star}/${request.watcher}`);
      const stopped = `The watcher ${request.watcher} is not running: its tool ${request.tool} has no answer now.`;
      if (slot?.running === undefined) return yield* Effect.fail(stopped);
      const delivered: Delivered = {
        id: yield* newId,
        source: origin,
        type: `${TOOL_CALL}${request.tool}`,
        subject: request.threadId,
        time: isoOf(yield* now),
        data: { ...(request.input as object), ...(request.bound as object) },
      };
      // In the runtime's scope, not the caller's: a thread that stops waiting leaves no handler running
      // outside the lock, and its call is recorded all the same.
      const ended = yield* Effect.flatMap(
        Effect.forkIn(
          slot.lock.withPermits(1)(
            Effect.gen(function* () {
              // The version is read under the lock, as a redelivery's is.
              const running = slot.running;
              if (running === undefined)
                return { outcome: "refused" as const, error: stopped, result: undefined };
              const tool = running.loaded.tools.get(request.tool);
              if (tool !== undefined)
                return yield* handle(slot, running.loaded, tool, delivered, false);
              const error = `The watcher ${request.watcher}'s running version no longer declares the tool ${request.tool}.`;
              const at = isoOf(yield* now);
              yield* slot.files
                .append({
                  event: delivered,
                  subscription: `${TOOL_KEY}${request.tool}`,
                  version: running.loaded.version,
                  outcome: "threw",
                  error,
                  calls: [],
                  started: at,
                  ended: at,
                })
                .pipe(
                  Effect.andThen(
                    raise(
                      slot.star,
                      HANDLER_FAILED,
                      slot.name,
                      encodeHandlerFailed({
                        star: slot.star.id,
                        watcher: slot.name,
                        version: running.loaded.version,
                        kind: "threw",
                        event: delivered,
                        error,
                        attempt: 1,
                      }),
                    ),
                  ),
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Could not record a call of a tool no longer declared.", {
                      starId: slot.star.id,
                      watcher: slot.name,
                      cause,
                    }),
                  ),
                );
              return { outcome: "threw" as const, error, result: undefined };
            }),
          ),
          scope,
        ),
        Fiber.join,
      );
      return ended.outcome === "returned"
        ? ended.result
        : yield* Effect.fail(
            ended.error ?? `The tool ${request.tool}'s handler ended with no answer.`,
          );
    }).pipe(
      Effect.mapError((error) => (typeof error === "string" ? error : messageOf(error))),
      Effect.withSpan("Watchers.call"),
      Effect.provide(services),
    );

  /** A cursor its source could not resume from: raised as missed, dropped under the lock, so the next subscription starts from now. */
  const missed = (slot: Slot, subscription: Subscription, lost: CursorLost) =>
    slot.lock.withPermits(1)(
      Effect.gen(function* () {
        yield* raise(
          slot.star,
          MISSED,
          slot.name,
          encodeMissed({
            star: slot.star.id,
            watcher: slot.name,
            subscription: subscription.key,
            error: lost.message,
          }),
        );
        const cursors = yield* slot.files.readCursors;
        yield* slot.files.writeCursors(
          Object.fromEntries(Object.entries(cursors).filter(([key]) => key !== subscription.key)),
        );
      }),
    );

  /** A subscription's life: from its cursor, each event handled in turn, subscribing again after its source ends. */
  const subscribe = (slot: Slot, loaded: Loaded, subscription: Subscription) =>
    Effect.gen(function* () {
      const cursors = yield* slot.files.readCursors;
      const lost = yield* subscription.source
        .subscribe({
          star: slot.star,
          directory: slot.files.dir,
          filter: subscription.filter,
          cursor: cursors[subscription.key],
        })
        .pipe(
          // One at a time, in the source's order: a position is written only once every event
          // before it was handled, so a stop mid-handler leaves the cursor before that event.
          Stream.runForEach((told) =>
            slot.lock.withPermits(1)(
              "_tag" in told
                ? moveCursor(slot, subscription, told.id)
                : handle(slot, loaded, takerOf(subscription), told),
            ),
          ),
          Effect.as(undefined),
          Effect.catchTag("CursorLost", Effect.succeed),
        );
      // A source loses only a cursor the subscription has; one lost from now would raise missed without end.
      if (lost !== undefined && (yield* slot.files.readCursors)[subscription.key] === undefined)
        return yield* Effect.die(new Error(`${subscription.key} lost a cursor it does not have.`));
      // Subscribed again at once: from now is the moment the cursor is dropped.
      if (lost !== undefined) yield* missed(slot, subscription, lost);
      else yield* Effect.sleep(RESUBSCRIBE);
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("A watcher's subscription failed.", {
              starId: slot.star.id,
              watcher: slot.name,
              subscription: subscription.key,
              cause,
            }).pipe(Effect.andThen(Effect.sleep(RESUBSCRIBE))),
      ),
      Effect.forever,
    );

  /** Runs what the slot wants once no handler of it runs: the old subscriptions end, the new ones start from their cursors. */
  const switchTo = (slot: Slot) =>
    slot.lock
      .withPermits(1)(
        Effect.gen(function* () {
          if (slot.running !== undefined) yield* Fiber.interruptAll(slot.running.fibers);
          slot.running = undefined;
          const loaded = slot.wanted;
          if (loaded === undefined) {
            // A removed watcher's handler has ended and wrote its cursor: one put back starts from now.
            const cursors = path.join(slot.files.dir, "cursors.json");
            if (slot.removed && (yield* fs.exists(cursors))) yield* fs.remove(cursors);
            return;
          }
          // A subscription the version no longer has keeps no cursor: re-filtered, it starts from now.
          const cursors = yield* slot.files.readCursors;
          const kept = Object.fromEntries(
            Object.entries(cursors).filter(([key]) =>
              loaded.subscriptions.some((each) => each.key === key),
            ),
          );
          if (Object.keys(kept).length !== Object.keys(cursors).length)
            yield* slot.files.writeCursors(kept);
          const fibers = yield* Effect.forEach(loaded.subscriptions, (subscription) =>
            Effect.forkIn(subscribe(slot, loaded, subscription), scope),
          );
          slot.running = { loaded, fibers };
          yield* running(slot.star, slot.name, [...loaded.tools.values()]);
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not switch a watcher's version.", {
            starId: slot.star.id,
            watcher: slot.name,
            cause,
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            slot.switching = false;
            // What the pass wanted meanwhile is switched to on the next.
            if (slot.wanted !== slot.running?.loaded) stale = true;
          }),
        ),
      );

  const want = Effect.fn("Watchers.want")(function* (slot: Slot, loaded: Loaded | undefined) {
    slot.wanted = loaded;
    if (slot.switching || (slot.running?.loaded === loaded && !slot.removed)) return;
    slot.switching = true;
    yield* Effect.forkIn(switchTo(slot), scope);
  });

  const slotOf = (star: Star, name: string, folder: string): Slot => {
    const key = `${star.id}/${name}`;
    const known = slots.get(key);
    if (known !== undefined) return known;
    const slot: Slot = {
      folder,
      enabled: true,
      refused: null,
      star,
      name,
      files: watcherFiles(path, path.join(directory, star.id, name)),
      lock: Semaphore.makeUnsafe(1),
      running: undefined,
      wanted: undefined,
      switching: false,
      removed: false,
    };
    slots.set(key, slot);
    return slot;
  };

  const read = Effect.fn("Watchers.read")(function* (off: boolean) {
    const bundles = (yield* stars.list).filter((star) => star.form === "bundle");
    const seen = new Set<string>();
    for (const star of bundles) {
      if (!watched.has(star.root)) watched.set(star.root, yield* watch(star.root));
      const found = yield* find(star.root).pipe(
        Effect.catchCause((cause) =>
          Effect.as(
            Effect.logWarning("Could not read a Star's watchers.", { starId: star.id, cause }),
            undefined,
          ),
        ),
      );
      // A Star whose folder could not be read keeps what runs.
      if (found === undefined) {
        for (const key of slots.keys()) if (key.startsWith(`${star.id}/`)) seen.add(key);
        continue;
      }
      for (const watcher of found) {
        const slot = slotOf(star, watcher.name, watcher.folder);
        slot.star = star;
        slot.removed = false;
        slot.folder = watcher.folder;
        slot.enabled = watcher.enabled;
        // Files not tried are not known to load.
        if (off || !watcher.enabled) slot.refused = null;
        seen.add(`${star.id}/${watcher.name}`);
        const loaded =
          off || !watcher.enabled
            ? undefined
            : yield* resolve(star, watcher, slot).pipe(
                Effect.catchCause((cause) =>
                  Effect.as(
                    Effect.logWarning("Could not load a watcher.", {
                      starId: star.id,
                      watcher: watcher.name,
                      cause,
                    }),
                    slot.wanted,
                  ),
                ),
              );
        yield* want(slot, loaded);
      }
    }
    // A removed watcher stops, its cursors dropped and its state and record kept; its slot, and so
    // its lock, stays for its return. A watcher whose Star is not listed now only stops.
    for (const [key, slot] of slots) {
      if (seen.has(key) || slot.removed) continue;
      if (bundles.some((star) => star.id === slot.star.id)) slot.removed = true;
      yield* want(slot, undefined);
    }
    for (const [root, fiber] of watched)
      if (!bundles.some((star) => star.root === root)) yield* Fiber.interrupt(fiber);
  });

  const pass = Effect.gen(function* () {
    const at = yield* now;
    const off = yield* fs.exists(offFile);
    const switched = wasOff !== undefined && wasOff !== off;
    wasOff = off;
    const backstop = readAt === undefined || at - readAt >= BACKSTOP_MS;
    // A bundle Star created since the last read is watched now and read after the same quiet as a change.
    for (const star of yield* stars.list)
      if (star.form === "bundle" && !watched.has(star.root)) {
        watched.set(star.root, yield* watch(star.root));
        stale = true;
        changedAt = at;
      }
    if (!switched && !backstop && !(stale && at - changedAt >= QUIET_MS)) return;
    // Cleared before the read, so a change the watch tells of meanwhile reads again.
    stale = false;
    readAt = at;
    yield* read(off);
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Could not look at the Stars' watchers.", { cause }),
    ),
    Effect.withSpan("Watchers.pass"),
    Effect.provide(services),
  );

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      delete (globalThis as Record<symbol, unknown>)[Symbol.for(PACKAGE_GLOBAL)];
    }),
  );

  const list = Effect.gen(function* () {
    const failures = new Map<string, ReadonlyArray<Delivered>>();
    const listed: Array<Listed> = [];
    for (const slot of slots.values()) {
      if (slot.removed) continue;
      const raised =
        failures.get(slot.star.id) ??
        (yield* readFailures(failuresFile(slot.star)).pipe(Effect.orElseSucceed(() => [])));
      failures.set(slot.star.id, raised);
      listed.push({
        star: slot.star,
        name: slot.name,
        folder: slot.folder,
        enabled: slot.enabled,
        running: slot.running?.loaded.version ?? null,
        refused: slot.refused,
        state: path.join(slot.files.dir, "state.json"),
        record: slot.files.record,
        failures: raised.filter((event) => event.subject === slot.name).slice(-LAST_FAILURES),
      });
    }
    listed.sort(
      (left, right) =>
        left.star.id.localeCompare(right.star.id) || left.name.localeCompare(right.name),
    );
    return { off: yield* Effect.orElseSucceed(fs.exists(offFile), () => false), watchers: listed };
  }).pipe(Effect.provide(services));

  return { pass, call, directory, list } satisfies Runtime;
});
