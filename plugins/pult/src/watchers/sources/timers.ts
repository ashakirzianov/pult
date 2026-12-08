/**
 * A watcher's timers (`generic-star.task`, §5), kept in its `timers.json`, once per key, each told
 * once on the tick at or past its instant. A told timer is numbered before it is told and its id
 * leads with the number, so a cursor resumes by telling again those after it; a new subscription
 * passes those told before it, and one never told fires as it falls due, a past instant at once.
 */
import {
  Cause,
  DateTime,
  Effect,
  FileSystem,
  Path,
  Queue,
  Scheduler,
  Semaphore,
  Stream,
} from "../../host.ts";
import { PultGroup } from "../package/pult.ts";
import { CursorLost, passed, source, type Subscribed, type Told } from "../runtime.ts";
import { type Delivered, readJson, writeJson } from "../store.ts";

const FILE = "timers.json";

type Data = { readonly [key: string]: unknown };

interface Timer {
  /** Its instant, as `DateTime.formatIso` writes it. */
  readonly at: string;
  readonly data: Data;
  /** Its number in the order told; unset until it is. */
  readonly told?: number;
}

interface Timers {
  /** The number of the last timer told; 0 before any. */
  readonly told: number;
  readonly timers: { readonly [key: string]: Timer };
}

const NONE: Timers = { told: 0, timers: {} };

/** `<told> <key>`: the number first, which is all a cursor is read for. */
const idOf = (key: string, told: number) => `${told} ${key}`;

const toldOf = (id: string): number | undefined => {
  const told = Number(id.split(" ", 1)[0]);
  return Number.isSafeInteger(told) && told >= 0 ? told : undefined;
};

/** `set` for `pult.timers.set`, `source` for `pult.timers.due`. `origin` is the events' `source`. */
export const make = Effect.fn("WatcherSources.timers")(function* (origin: string) {
  const path = yield* Path.Path;
  const scheduler = yield* Scheduler.Scheduler;
  /** Held by every read and write of a timers file, so a set and a tick never lose each other's. */
  const lock = yield* Semaphore.make(1);
  /** Each subscribed watcher's folder, with what tells its subscriptions. */
  const listening = new Map<string, Set<(events: ReadonlyArray<Delivered>) => void>>();

  const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const read = (directory: string) =>
    readJson<Timers>(path.join(directory, FILE), NONE).pipe(Effect.provide(files));
  const write = (directory: string, timers: Timers) =>
    writeJson(path.join(directory, FILE), timers).pipe(Effect.provide(files));

  const eventOf = (key: string, timer: Timer & { readonly told: number }): Delivered => ({
    id: idOf(key, timer.told),
    source: origin,
    type: "pult.timers.due",
    subject: key,
    time: timer.at,
    data: timer.data,
  });

  /** Sets the timer `key` of the watcher whose folder is `directory`; a key set before sets nothing. */
  const set = (
    directory: string,
    input: { readonly key: string; readonly at: string; readonly data: Data },
  ) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const timers = yield* read(directory);
        if (Object.hasOwn(timers.timers, input.key)) return;
        const at = DateTime.formatIso(DateTime.makeUnsafe(input.at));
        yield* write(directory, {
          ...timers,
          timers: { ...timers.timers, [input.key]: { at, data: input.data } },
        });
      }),
    );

  /** Tells the subscriptions of the watcher at `directory` its timers due by now, numbered and written first. */
  const tellDue = (
    directory: string,
    tells: ReadonlySet<(events: ReadonlyArray<Delivered>) => void>,
  ) =>
    Effect.gen(function* () {
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const timers = yield* read(directory);
      const due = Object.entries(timers.timers)
        .filter(([, timer]) => timer.told === undefined && Date.parse(timer.at) <= now)
        .toSorted(([a, x], [b, y]) => Date.parse(x.at) - Date.parse(y.at) || (a < b ? -1 : 1));
      if (due.length === 0) return;
      const numbered = due.map(
        ([key, timer], index) => [key, { ...timer, told: timers.told + index + 1 }] as const,
      );
      yield* write(directory, {
        told: timers.told + due.length,
        timers: { ...timers.timers, ...Object.fromEntries(numbered) },
      });
      const events = numbered.map(([key, timer]) => eventOf(key, timer));
      for (const tell of tells) tell(events);
    }).pipe(
      // One watcher's file that cannot be read or written holds up no other's timers.
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("The watchers' timers could not be read or written.", {
              directory,
              cause,
            }),
      ),
    );

  const tick = Effect.forEach(listening, ([directory, tells]) => tellDue(directory, tells), {
    discard: true,
  });
  yield* scheduler.register("pult-watchers-timers", lock.withPermits(1)(tick));

  return {
    set,
    source: source(
      "pult",
      PultGroup,
      "timers.due",
      ({ directory, cursor }: Subscribed<Record<string, never>>) =>
        Stream.callback<Told, CursorLost>((queue) =>
          lock.withPermits(1)(
            Effect.gen(function* () {
              const timers = yield* Effect.orDie(read(directory));
              const after = cursor === undefined ? timers.told : toldOf(cursor);
              if (after === undefined || after > timers.told)
                return yield* new CursorLost({
                  message: `Its cursor, "${cursor}", is no timer told by ${path.join(directory, FILE)}, so which were handled is unknown; it delivers from now.`,
                });
              if (cursor === undefined) Queue.offerUnsafe(queue, passed(String(after)));
              // Told before and not handled: told again, in the order first told.
              const again = Object.entries(timers.timers)
                .flatMap(([key, timer]) =>
                  timer.told !== undefined && timer.told > after
                    ? [eventOf(key, { ...timer, told: timer.told })]
                    : [],
                )
                .toSorted((a, b) => toldOf(a.id)! - toldOf(b.id)!);
              Queue.offerAllUnsafe(queue, again);
              const tell = (events: ReadonlyArray<Delivered>) =>
                void Queue.offerAllUnsafe(queue, events);
              yield* Effect.acquireRelease(
                Effect.sync(() => {
                  const tells = listening.get(directory) ?? new Set();
                  listening.set(directory, tells.add(tell));
                }),
                () =>
                  Effect.sync(() => {
                    const tells = listening.get(directory);
                    tells?.delete(tell);
                    if (tells?.size === 0) listening.delete(directory);
                  }),
              );
              // What fell due while it was not subscribed is told now, not on the next tick.
              yield* tellDue(directory, listening.get(directory)!);
            }),
          ),
        ),
    ),
  };
});
