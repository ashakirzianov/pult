import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";

import { Effect, Queue, Scheduler, Stream } from "../../host.ts";
import type { Star } from "../../stars/stars.ts";
import type { Delivered } from "../store.ts";
import * as TimeSource from "./time.ts";

const star: Star = {
  id: "star-1",
  name: "",
  description: "",
  tint: "amber",
  created: "2026-11-01T00:00:00.000Z",
  defaultChannel: "main",
  root: "/nowhere",
  form: "bundle",
  projectId: ProjectId.make("project-1"),
};

/** The source over a Scheduler whose 5-second tick the test runs by hand, and a subscription's events in a queue. */
const harness = Effect.gen(function* () {
  let tick: Effect.Effect<void> | undefined;
  const source = yield* TimeSource.make("pult@env-1").pipe(
    Effect.provideService(Scheduler.Scheduler, {
      register: <E, R>(_name: string, runDueWork: Effect.Effect<void, E, R>) =>
        Effect.map(Effect.context<R>(), (context) => {
          tick = runDueWork.pipe(Effect.provideContext(context), Effect.orDie);
        }),
    }),
  );
  const subscribe = (filter: unknown, cursor?: string) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<Delivered>();
      const passed: Array<string> = [];
      yield* source.subscribe({ star, directory: "/nowhere", filter, cursor }).pipe(
        Stream.runForEach((told) =>
          "_tag" in told
            ? Effect.sync(() => void passed.push(told.id))
            : Effect.asVoid(Queue.offer(events, told)),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      return { events, passed };
    });
  const ticked = Effect.suspend(() => tick!).pipe(Effect.andThen(Effect.yieldNow));
  return { source, subscribe, ticked };
});

describe("the time source", () => {
  it.effect(
    "fires a due rule on the tick past it, then the next due; with no cursor from now, told as its start",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-04T08:59:58Z"));
        const h = yield* harness;
        const { events, passed } = yield* h.subscribe({ timezone: "UTC", time: "09:00" });
        yield* h.ticked;
        assert.strictEqual(yield* Queue.size(events), 0);
        assert.deepStrictEqual(passed, ["2026-12-04T08:59:58.000Z UTC every day 09:00"]);

        yield* TestClock.setTime(Date.parse("2026-12-04T09:00:03Z"));
        yield* h.ticked;
        yield* h.ticked;
        const first = yield* Queue.take(events);
        assert.deepStrictEqual(first, {
          id: "2026-12-04T09:00:00.000Z UTC every day 09:00",
          source: "pult@env-1",
          type: "pult.time",
          subject: "every day 09:00",
          time: "2026-12-04T09:00:00.000Z",
          data: { due: "2026-12-04T09:00:00.000Z" },
        });
        assert.strictEqual(yield* Queue.size(events), 0);

        yield* TestClock.setTime(Date.parse("2026-12-05T09:00:01Z"));
        yield* h.ticked;
        assert.strictEqual((yield* Queue.take(events)).time, "2026-12-05T09:00:00.000Z");
      }).pipe(Effect.scoped),
  );

  it.effect("resumed from its start, fires what came due while it was not subscribed", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T08:59:58Z"));
      const h = yield* harness;
      const first = yield* h.subscribe({ timezone: "UTC", time: "09:00" });
      yield* TestClock.setTime(Date.parse("2026-12-04T09:10:00Z"));
      const again = yield* h.subscribe({ timezone: "UTC", time: "09:00" }, first.passed[0]);
      assert.strictEqual((yield* Queue.take(again.events)).time, "2026-12-04T09:00:00.000Z");
      assert.deepStrictEqual(again.passed, []);
    }).pipe(Effect.scoped),
  );

  it.effect("fires only the latest occurrence missed since its cursor, at once", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T10:20:00Z"));
      const h = yield* harness;
      // Asleep since the 1st's: three occurrences missed.
      const { events } = yield* h.subscribe(
        { timezone: "UTC", time: "09:00" },
        "2026-12-01T09:00:00.000Z UTC every day 09:00",
      );
      assert.strictEqual((yield* Queue.take(events)).time, "2026-12-04T09:00:00.000Z");
      yield* h.ticked;
      assert.strictEqual(yield* Queue.size(events), 0);

      // Counted from midnight in its zone: hourly in Kolkata, UTC+05:30, falls on UTC's half hours.
      const zoned = yield* h.subscribe(
        { timezone: "Asia/Kolkata", every: "1h" },
        "2026-12-04T08:30:00.000Z Asia/Kolkata every 1h",
      );
      assert.strictEqual((yield* Queue.take(zoned.events)).time, "2026-12-04T09:30:00.000Z");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses at load a rule a schedule would refuse, with the schedule's reason", () =>
    Effect.gen(function* () {
      const h = yield* harness;
      const refused = (filter: unknown) => {
        const exit = h.source.decodeFilter(filter);
        return Exit.isFailure(exit) ? exit.cause : undefined;
      };
      assert.isTrue(
        Exit.isSuccess(h.source.decodeFilter({ timezone: "UTC", days: ["mon"], time: "09:30" })),
      );
      assert.match(String(refused({ timezone: "UTC" })), /neither `time` nor `every`/);
      assert.match(String(refused({ timezone: "Mars/Olympus", time: "09:00" })), /Mars\/Olympus/);
      assert.match(
        String(refused({ timezone: "UTC", time: "09:00", every: "1h" })),
        /both `time` and `every`/,
      );
      // The payload's own Schema refuses an `every` no schedule has.
      assert.isTrue(Exit.isFailure(h.source.decodeFilter({ timezone: "UTC", every: "5m" })));
    }).pipe(Effect.scoped),
  );
});
