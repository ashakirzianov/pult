/**
 * The time source, `pult.time` (design §3): a schedule's rule (`../../schedules/schedule.ts`),
 * compared with the clock on the server's 5-second tick. A subscription keeps its next due instant;
 * a tick past it fires the latest due one at or before now, so after downtime or sleep only the
 * latest missed occurrence fires, its due instant as the event's `time`. The cursor is that event's id.
 */
import { DateTime, Effect, Queue, Scheduler, Stream } from "../../host.ts";
import {
  latestDue,
  nextDue,
  parseRule,
  parseZone,
  ruleInWords,
  type When,
} from "../../schedules/schedule.ts";
import { PultGroup } from "../package/pult.ts";
import { passed, source, type Subscribed, type Told } from "../runtime.ts";

/** A watcher's rule, as `pult.time`'s payload decodes it. */
interface Filter {
  readonly timezone: string;
  readonly time?: string;
  readonly days?: ReadonlyArray<string>;
  readonly date?: string;
  readonly every?: string;
}

/** The filter as a schedule's fields, so its rule is read by the schedule's own rules and words. */
const whenOf = (filter: Filter): When | string => {
  const fields = new Map<string, string>();
  for (const [key, value] of Object.entries(filter))
    if (value !== undefined)
      fields.set(key, Array.isArray(value) ? `[${value.join(", ")}]` : String(value));
  const zone = parseZone(fields);
  if (!zone.ok) return zone.problem;
  const rule = parseRule(fields);
  return rule.ok ? { zone: zone.zone, rule: rule.rule } : rule.problem;
};

const isoOf = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

/** An id names the due instant first, or a start's instant, the instant a cursor resumes after, then the rule. */
const idOf = (due: number, filter: Filter, when: When) =>
  `${isoOf(due)} ${filter.timezone} ${ruleInWords(when.rule)}`;

const dueOfId = (id: string): number | undefined => {
  const due = Date.parse(id.split(" ", 1)[0] ?? "");
  return Number.isNaN(due) ? undefined : due;
};

interface Due {
  /** The next due instant to fire at; undefined once a rule has none left. */
  next: number | undefined;
  readonly fire: (due: number, at: number) => void;
  readonly when: When;
}

/** `pult.time`, its subscriptions checked on the server's tick. `origin` is the events' `source`. */
export const make = Effect.fn("WatcherSources.time")(function* (origin: string) {
  const scheduler = yield* Scheduler.Scheduler;
  const subscriptions = new Set<Due>();
  const now = Effect.map(DateTime.now, DateTime.toEpochMillis);

  const tick = Effect.map(now, (at) => {
    for (const each of subscriptions) {
      if (each.next === undefined || each.next > at) continue;
      // The latest due at or before now: a run of missed occurrences fires once.
      each.fire(latestDue(each.when, at) ?? each.next, at);
    }
  });
  yield* scheduler.register("pult-watchers-time", tick);

  return source(
    "pult",
    PultGroup,
    "time",
    ({ filter, cursor }: Subscribed<Filter>) =>
      Stream.callback<Told>((queue) =>
        Effect.gen(function* () {
          const when = whenOf(filter);
          if (typeof when === "string")
            return yield* Effect.die(new Error(`A rule the load refused ran: ${when}`));
          const from = cursor === undefined ? yield* now : dueOfId(cursor);
          if (from === undefined)
            return yield* Effect.die(new Error(`"${cursor}" is no time event's id.`));
          // From now, told as the start: a later subscribe fires what came due meanwhile.
          if (cursor === undefined) Queue.offerUnsafe(queue, passed(idOf(from, filter, when)));
          const due: Due = {
            when,
            next: nextDue(when, from),
            fire: (instant, at) => {
              due.next = nextDue(when, Math.max(instant, at));
              const time = isoOf(instant);
              Queue.offerUnsafe(queue, {
                id: idOf(instant, filter, when),
                source: origin,
                type: "pult.time",
                subject: ruleInWords(when.rule),
                time,
                data: { due: time },
              });
            },
          };
          yield* Effect.acquireRelease(
            Effect.sync(() => subscriptions.add(due)),
            () => Effect.sync(() => subscriptions.delete(due)),
          );
          // A cursor's missed occurrence fires now, not on the next tick.
          yield* tick;
        }),
      ),
    (filter) => {
      const when = whenOf(filter);
      return typeof when === "string" ? when : undefined;
    },
  );
});
