import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";

import { Effect, FileSystem, Path, Queue, Scheduler, Schema, Stream } from "../../host.ts";
import type { Star } from "../../stars/stars.ts";
import { CursorLost, type Told } from "../runtime.ts";
import * as TimerSource from "./timers.ts";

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

const isCursorLost = Schema.is(CursorLost);

/** One server's timers over a Scheduler whose 5-second tick the test runs by hand; a second `server` is a restart. */
const server = Effect.gen(function* () {
  let tick: Effect.Effect<void> | undefined;
  const timers = yield* TimerSource.make("pult@env-1").pipe(
    Effect.provideService(Scheduler.Scheduler, {
      register: <E, R>(_name: string, runDueWork: Effect.Effect<void, E, R>) =>
        Effect.map(Effect.context<R>(), (context) => {
          tick = runDueWork.pipe(Effect.provideContext(context), Effect.orDie);
        }),
    }),
  );
  /** A subscription of the watcher at `directory`, what it tells in a queue, until the test's scope closes. */
  const subscribe = (directory: string, cursor?: string) =>
    Effect.gen(function* () {
      const told = yield* Queue.unbounded<Told>();
      yield* timers.source.subscribe({ star, directory, filter: {}, cursor }).pipe(
        Stream.runForEach((each) => Queue.offer(told, each)),
        Effect.forkScoped,
      );
      return told;
    });
  return { set: timers.set, source: timers.source, subscribe, ticked: Effect.suspend(() => tick!) };
});

/** The next `count` told, waited for: a position as `passed`, an event as what a handler reads. */
const next = (told: Queue.Queue<Told>, count: number) =>
  Effect.forEach(Array.from({ length: count }), () =>
    Effect.map(Queue.take(told), (each) =>
      "_tag" in each
        ? { passed: each.id }
        : { id: each.id, subject: each.subject, time: each.time, data: each.data },
    ),
  );

describe("the timers source", () => {
  it.effect(
    "tells a watcher its timer once on the tick past it, a past one at once, a key set once",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        const mine = path.join(home, "star-1", "channel");
        yield* TestClock.setTime(Date.parse("2026-12-08T08:59:58Z"));
        const h = yield* server;
        yield* h.set(mine, {
          key: "remind:a",
          at: "2026-12-08T10:00:00+01:00",
          data: { text: "a" },
        });
        yield* h.set(mine, {
          key: "remind:a",
          at: "2026-12-08T08:00:00Z",
          data: { text: "again" },
        });
        yield* h.set(mine, { key: "remind:b", at: "2026-12-08T09:00:10Z", data: { text: "b" } });
        yield* h.set(mine, { key: "past", at: "2026-12-01T00:00:00Z", data: {} });
        // Another watcher's timer is told to it alone.
        const theirs = path.join(home, "star-1", "other");
        yield* h.set(theirs, { key: "past", at: "2026-12-01T00:00:00Z", data: {} });

        // From now: none told before, and the past timer due at once.
        const first = yield* h.subscribe(mine);
        assert.deepStrictEqual(yield* next(first, 2), [
          { passed: "0" },
          { id: "1 past", subject: "past", time: "2026-12-01T00:00:00.000Z", data: {} },
        ]);
        // A second subscription of the watcher starts after what was told before it.
        const second = yield* h.subscribe(mine);
        assert.deepStrictEqual(yield* next(second, 1), [{ passed: "1" }]);
        yield* TestClock.setTime(Date.parse("2026-12-08T09:00:12Z"));
        yield* h.ticked;
        yield* h.ticked;
        const told = [
          {
            id: "2 remind:a",
            subject: "remind:a",
            time: "2026-12-08T09:00:00.000Z",
            data: { text: "a" },
          },
          {
            id: "3 remind:b",
            subject: "remind:b",
            time: "2026-12-08T09:00:10.000Z",
            data: { text: "b" },
          },
        ];
        assert.deepStrictEqual(yield* next(first, 2), told);
        assert.deepStrictEqual(yield* next(second, 2), told);
        // Set again once told, a key sets nothing: the next told is the next key's.
        yield* h.set(mine, { key: "remind:a", at: "2026-12-08T09:00:00Z", data: { text: "a" } });
        yield* h.ticked;
        yield* h.set(mine, { key: "remind:c", at: "2026-12-08T09:00:00Z", data: { text: "c" } });
        yield* h.ticked;
        assert.deepStrictEqual(yield* next(first, 1), [
          {
            id: "4 remind:c",
            subject: "remind:c",
            time: "2026-12-08T09:00:00.000Z",
            data: { text: "c" },
          },
        ]);
        assert.deepStrictEqual(yield* next(yield* h.subscribe(theirs), 2), [
          { passed: "0" },
          { id: "1 past", subject: "past", time: "2026-12-01T00:00:00.000Z", data: {} },
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "after a restart, tells again what was told after the cursor, then what fell due meanwhile",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        const mine = path.join(home, "star-1", "channel");
        yield* TestClock.setTime(Date.parse("2026-12-08T09:00:00Z"));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* server;
            yield* before.set(mine, { key: "a", at: "2026-12-08T09:00:00Z", data: { n: 1 } });
            yield* before.set(mine, { key: "b", at: "2026-12-08T09:00:00Z", data: { n: 2 } });
            yield* before.set(mine, { key: "later", at: "2026-12-08T12:00:00Z", data: { n: 3 } });
            assert.strictEqual((yield* next(yield* before.subscribe(mine), 3)).length, 3);
          }),
        );

        // Down past `later`; the handler finished `a` and was stopped in `b`.
        yield* TestClock.setTime(Date.parse("2026-12-08T13:00:00Z"));
        const after = yield* server;
        assert.deepStrictEqual(yield* next(yield* after.subscribe(mine, "1 a"), 2), [
          { id: "2 b", subject: "b", time: "2026-12-08T09:00:00.000Z", data: { n: 2 } },
          { id: "3 later", subject: "later", time: "2026-12-08T12:00:00.000Z", data: { n: 3 } },
        ]);

        // A cursor past every timer told is lost.
        const lost = yield* Stream.runCollect(
          after.source.subscribe({ star, directory: mine, filter: {}, cursor: "9 gone" }),
        ).pipe(Effect.exit);
        const error = Exit.isFailure(lost) ? lost.cause.reasons[0] : undefined;
        assert.isTrue(error?._tag === "Fail" && isCursorLost(error.error));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
