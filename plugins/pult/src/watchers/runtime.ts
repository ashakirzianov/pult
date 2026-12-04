/**
 * The watcher runtime (design §1, §5, §6): a bundle Star's `<name>.watcher/main.ts` read on a change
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
import { HandlerFailed, LoadFailed } from "./package/pult.ts";
import {
  type Event,
  type Handler,
  isEventSource,
  isOn,
  isWatcher,
  type Watcher,
} from "./package/watcher.ts";
import {
  appendFailure,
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
  find,
  type Found,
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

/**
 * An event source a watcher can name in `on`: one stream RPC of an extension's group, whose payload
 * is the watcher's filter and whose element the event's data. `subscribe` streams the Star's events
 * after `cursor`, the `id` of the last one its subscription handled, or from now where there is none.
 */
export interface Source {
  readonly type: string;
  /** A watcher's filter as the source's payload decodes it. */
  readonly decodeFilter: Decoder;
  /** An event's encoded data as the source's element decodes it. */
  readonly decodeData: Decoder;
  readonly subscribe: (input: {
    readonly star: Star;
    readonly filter: unknown;
    readonly cursor: string | undefined;
  }) => Stream.Stream<Delivered>;
}

type Decoder = (input: unknown) => Exit.Exit<unknown, Schema.SchemaError>;

const decoder = (schema: Schema.Top): Decoder =>
  Schema.decodeUnknownExit(schema as Schema.Codec<unknown, unknown>);

/** Makes the stream RPC `tag` of extension `name`'s group a source, its events streamed by `subscribe`. */
export const source = <Rpcs extends Rpc.Any>(
  name: string,
  group: RpcGroup.RpcGroup<Rpcs>,
  tag: Rpcs["_tag"],
  subscribe: Source["subscribe"],
): Source => {
  const rpc = group.requests.get(tag) as Rpc.AnyWithProps | undefined;
  if (rpc === undefined || !RpcSchema.isStreamSchema(rpc.successSchema))
    throw new Error(`${name}.${tag} is no event source of its group.`);
  return {
    type: `${name}.${tag}`,
    decodeFilter: decoder(rpc.payloadSchema),
    decodeData: decoder(Schema.toCodecJson(rpc.successSchema.success)),
    subscribe,
  };
};

/** The watcher a handler's calls are made by. */
export interface Caller {
  readonly star: Star;
  readonly watcher: string;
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
  readonly handler: Handler<unknown, unknown>;
}

interface Loaded {
  readonly version: string;
  readonly deadline: Duration.Duration;
  readonly subscriptions: ReadonlyArray<Subscription>;
}

/** A watcher as the runtime keeps it, by `<star id>/<name>`. */
interface Slot {
  readonly star: Star;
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
}

/** What the runtime offers the plugin and the units after it. */
export interface Runtime {
  /** One look: the watchers read again where the watch, a quiet spell or the backstop says so, each running what it should. */
  readonly pass: Effect.Effect<void>;
  /** Where the runtime keeps its files: `<stateDir>/plugins/pult/watchers`. */
  readonly directory: string;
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
  const byType = new Map(sources.map((each) => [each.type, each]));

  // Before any watcher is imported: `@pult/watcher` above the versions hands a watcher this module.
  (globalThis as Record<symbol, unknown>)[Symbol.for(PACKAGE_GLOBAL)] = Package;
  yield* writePackageShim(directory, Object.keys(Package));

  let compiler: Toolchain.Toolchain | undefined;
  /** Versions refused by this server, by `<star id>/<name> <version>`. */
  const refused = new Set<string>();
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
              batch.changes.some((change) => change.path.split("/")[0]?.endsWith(".watcher"))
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

  /** Raises a failure event: appended to the Star's failures, where the failures source finds it. */
  const raise = Effect.fn("Watchers.raise")(function* (
    star: Star,
    type: typeof HANDLER_FAILED | typeof LOAD_FAILED,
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
    yield* Effect.logWarning("A watcher failed.", {
      starId: star.id,
      watcher: subject,
      type,
      data,
    });
  });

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
    const keys = new Map<string, number>();
    for (const [index, on] of watcher.handlers.entries()) {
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
    return { version, deadline: deadline.value, subscriptions };
  };

  /** Imports a version from its folder; `check` typechecks it first. */
  const load = Effect.fn("Watchers.load")(function* (version: string, check: boolean) {
    const folder = path.join(versionsDir, version);
    if (check) {
      if (compiler === undefined) {
        const toolchain = yield* Effect.result(Toolchain.load());
        if (toolchain._tag === "Failure")
          return `The typecheck could not run: ${toolchain.failure.message}`;
        compiler = toolchain.success;
      }
      const diagnostics = typecheck(compiler, folder);
      if (diagnostics !== "") return `It does not typecheck:\n${diagnostics}`;
    }
    const url = yield* path.toFileUrl(path.join(folder, "main.ts"));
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
    if (slot.wanted?.version === version) return slot.wanted;
    const state = yield* slot.files.readLoad;
    // The last good version loads unchecked. A refused one is checked again only by a new server,
    // whose sources or package may let it load; its failed load is raised once all the same.
    const key = `${slot.star.id}/${slot.name} ${version}`;
    const loaded = refused.has(key)
      ? "It was refused before."
      : state.good === version
        ? yield* load(version, false)
        : yield* Effect.flatMap(copyVersion(versionsDir, version, found.files), () =>
            load(version, true),
          );
    if (typeof loaded !== "string") {
      if (state.good !== version) yield* slot.files.writeLoad({ ...state, good: version });
      return loaded;
    }
    refused.add(key);
    const good =
      state.good === null || state.good === version
        ? undefined
        : slot.wanted?.version === state.good
          ? slot.wanted
          : yield* load(state.good, false);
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

  /** One event through its handler, under the watcher's lock: the record, the failure event, then the cursor, which a redelivery leaves. */
  const handle = Effect.fn("Watchers.handle")(function* (
    slot: Slot,
    loaded: Loaded,
    subscription: Subscription,
    delivered: Delivered,
    redelivered = false,
  ) {
    const started = yield* now;
    const session = new Session();
    const decoded = subscription.source.decodeData(delivered.data);
    let outcome: Outcome;
    let error: string | undefined;
    if (decoded._tag === "Failure") {
      outcome = "refused";
      error = `Its data does not match ${delivered.type}: ${messageOf(Cause.squash(decoded.cause))}`;
    } else {
      const event: Event<unknown> = { ...delivered, data: decoded.value };
      const caller: Caller = {
        star: slot.star,
        watcher: slot.name,
        directory: slot.files.dir,
        redeliver: redeliver(slot.star),
      };
      const context: Package.Context = {
        ...apis(caller, session),
        state: stateOf(slot.files, session, run),
      };
      const ran = yield* Effect.tryPromise({
        try: async () => subscription.handler(event, context),
        catch: messageOf,
      }).pipe(Effect.timeoutOption(loaded.deadline), Effect.result);
      session.close();
      if (ran._tag === "Failure") {
        outcome = "threw";
        error = ran.failure;
      } else if (Option.isNone(ran.success)) {
        outcome = "timedOut";
        error = `It ran past its deadline, ${Duration.format(loaded.deadline)}.`;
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
              entry.subscription === subscription.key &&
              entry.event.source === delivered.source &&
              entry.event.id === delivered.id,
          ).length + 1
        : 0;
    const entry: RecordEntry = {
      event: delivered,
      subscription: subscription.key,
      version: loaded.version,
      outcome,
      ...(error === undefined ? {} : { error }),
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
    if (
      (outcome === "threw" || outcome === "timedOut") &&
      delivered.type !== HANDLER_FAILED &&
      delivered.type !== LOAD_FAILED
    )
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
    if (redelivered) return;
    const cursors = yield* Effect.orElseSucceed(slot.files.readCursors, () => ({}));
    yield* slot.files.writeCursors({ ...cursors, [subscription.key]: delivered.id });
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
              yield* handle(slot, running.loaded, subscription, event, true);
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

  /** A subscription's life: from its cursor, each event handled in turn, subscribing again after its source ends. */
  const subscribe = (slot: Slot, loaded: Loaded, subscription: Subscription) =>
    Effect.gen(function* () {
      const cursors = yield* slot.files.readCursors;
      yield* subscription.source
        .subscribe({
          star: slot.star,
          filter: subscription.filter,
          cursor: cursors[subscription.key],
        })
        .pipe(
          Stream.runForEach((delivered) =>
            slot.lock.withPermits(1)(handle(slot, loaded, subscription, delivered)),
          ),
        );
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("A watcher's subscription failed.", {
              starId: slot.star.id,
              watcher: slot.name,
              subscription: subscription.key,
              cause,
            }),
      ),
      Effect.andThen(Effect.sleep(RESUBSCRIBE)),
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

  const slotOf = (star: Star, name: string): Slot => {
    const key = `${star.id}/${name}`;
    const known = slots.get(key);
    if (known !== undefined) return known;
    const slot: Slot = {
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
        const slot = slotOf(star, watcher.name);
        slot.removed = false;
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

  return { pass, directory } satisfies Runtime;
});
