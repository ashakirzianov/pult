import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";

import { HostCallError, type ThreadEventAfter, ThreadEventsPruned } from "../../extension.ts";
import { Effect, Schema, Stream } from "../../host.ts";
import type { Star } from "../../stars/stars.ts";
import { CursorLost, type Told } from "../runtime.ts";
import * as ThreadSources from "./threads.ts";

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

const told: ReadonlyArray<ThreadEventAfter> = [
  { id: "1", _tag: "settled", threadId: "thread-a" },
  {
    id: "2",
    _tag: "run-ended",
    threadId: "thread-a",
    runId: "r1",
    messageId: "m1",
    outcome: "completed",
  },
  {
    id: "3",
    _tag: "run-ended",
    threadId: "thread-b",
    runId: "r2",
    messageId: "m2",
    outcome: "failed",
  },
  { id: "4", _tag: "waiting", threadId: "thread-b", requestId: "q1", kind: "approval" },
  { id: "5", _tag: "settled", threadId: "thread-b" },
];

/**
 * The contract's thread events over `told`, read in one batch, by its rules: its head "3", a cursor
 * past "5" refused, one behind `pruned.through` lost unless it is the newest.
 */
const pruned = { through: 1 };
const sources = ThreadSources.make("pult@env-1", {
  threadEventsHead: () => Effect.succeed("3"),
  threadEventsAfter: (cursor) =>
    Number(cursor) > 5
      ? Stream.fail(new HostCallError({ call: "threadEventsAfter", message: "past the head" }))
      : Number(cursor) < 5 && Number(cursor) < pruned.through
        ? Stream.fail(new ThreadEventsPruned({ cursor, prunedThrough: String(pruned.through) }))
        : Stream.fromIterable(told.filter((event) => Number(event.id) > Number(cursor))),
});

/** What a run told, by id: an event's, or `passed <id>`. */
const ids = (exit: Exit.Exit<ReadonlyArray<Told>, unknown>) =>
  Exit.isSuccess(exit)
    ? exit.value.map((told) => ("_tag" in told ? `passed ${told.id}` : told.id))
    : exit;

const run = (type: string, filter: unknown, cursor?: string) => {
  const source = sources.find((each) => each.type === type)!;
  return Stream.runCollect(source.subscribe({ star, directory: "/nowhere", filter, cursor })).pipe(
    Effect.exit,
  );
};

describe("the thread sources", () => {
  it.effect(
    "deliver their own events after the cursor, as its filter keeps them, from the head with none",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-04T08:00:00Z"));
        assert.deepStrictEqual(
          sources.map((each) => each.type),
          [
            "pult.threads.settled",
            "pult.threads.unsettled",
            "pult.threads.archived",
            "pult.threads.deleted",
            "pult.threads.runEnded",
            "pult.threads.waiting",
          ],
        );
        assert.deepStrictEqual(
          yield* run("pult.threads.runEnded", { outcome: "failed" }, "1"),
          Exit.succeed([
            {
              id: "3",
              source: "pult@env-1",
              type: "pult.threads.runEnded",
              subject: "thread-b",
              // When the source read it: the contract's events carry no time.
              time: "2026-12-04T08:00:00.000Z",
              data: { threadId: "thread-b", runId: "r2", messageId: "m2", outcome: "failed" },
            },
            // The batch's last event the filter dropped: a position passed.
            { _tag: "Passed", id: "5" },
          ]),
        );
        assert.deepStrictEqual(ids(yield* run("pult.threads.runEnded", {}, "1")), [
          "2",
          "3",
          "passed 5",
        ]);
        // No cursor: from the head, "3", told as its start.
        assert.deepStrictEqual(ids(yield* run("pult.threads.settled", {})), ["passed 3", "5"]);
        const waiting = yield* run("pult.threads.waiting", { kind: "approval" }, "1");
        assert.deepStrictEqual(
          Exit.isSuccess(waiting)
            ? waiting.value.map((told) => ("_tag" in told ? told : told.data))
            : waiting,
          [
            { threadId: "thread-b", requestId: "q1", kind: "approval" },
            { _tag: "Passed", id: "5" },
          ],
        );
      }),
  );

  it.effect("keep a narrow subscription's cursor live, so pruning loses none it passed", () =>
    Effect.gen(function* () {
      // It matched nothing: its cursor is where the batch left it, not the head it started at.
      const first = yield* run("pult.threads.deleted", {}, "3");
      assert.deepStrictEqual(ids(first), ["passed 5"]);
      pruned.through = 4;
      assert.deepStrictEqual(ids(yield* run("pult.threads.deleted", {}, "5")), []);
      // The cursor it would have kept without one is lost.
      assert.isTrue(Exit.isFailure(yield* run("pult.threads.deleted", {}, "3")));
      pruned.through = 1;
    }),
  );

  it.effect("lose a pruned cursor, naming it, and die on any other refusal", () =>
    Effect.gen(function* () {
      const pruned = yield* run("pult.threads.settled", {}, "0");
      assert.isTrue(Exit.isFailure(pruned));
      const error = Exit.isFailure(pruned) ? pruned.cause.reasons[0] : undefined;
      assert.isTrue(error?._tag === "Fail" && isCursorLost(error.error));
      assert.match(
        String(error?._tag === "Fail" ? (error.error as CursorLost).message : ""),
        /thread event 0, .*pruned through 1/,
      );
      const refused = yield* run("pult.threads.settled", {}, "9");
      assert.isTrue(Exit.isFailure(refused) && refused.cause.reasons[0]?._tag === "Die");
    }),
  );
});
