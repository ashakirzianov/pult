// @effect-diagnostics nodeBuiltinImport:off - the fixture drives the real CLI and server as a person would.
// @effect-diagnostics processEnvInEffect:off - outside a checkout the CLI reads its server from the environment, which the test swaps.
// The monore source over a real `monore` against `scm-server serve`. Skipped, with the reason
// printed, unless MONORE_TEST_BIN and MONORE_TEST_SERVER_BIN name the binaries.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as TestClock from "effect/testing/TestClock";

import {
  Duration,
  Effect,
  Layer,
  Queue,
  Schema,
  Stream,
  VcsAutomaticFetchInterval,
  VcsProcess,
} from "../../host.ts";
import * as MonoreCli from "../../monore/cli.ts";
import {
  landed,
  MONORE,
  skipped,
  startMonoreTestServer,
  suiteName,
  type MonoreTestServer,
} from "../../monore/driver.testkit.ts";
import type { Star } from "../../stars/stars.ts";
import * as Watchers from "../runtime.ts";
import type { Delivered } from "../store.ts";
import * as MonoreSource from "./monore.ts";

const isCursorLost = Schema.is(Watchers.CursorLost);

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

describe("changedPaths", () => {
  it("reads a diff's paths from its headers, from the tree's root", () => {
    assert.deepStrictEqual(
      MonoreSource.changedPaths(
        [
          "diff --git a/test/repo/a b.md b/test/repo/a b.md",
          "--- a/test/repo/a b.md",
          "+++ b/test/repo/a b.md",
          "+diff --git a/not/a header b/not/a header",
          "diff --git a/test/repo/c.md b/test/repo/c.md",
          "",
        ].join("\n"),
      ),
      ["/test/repo/a b.md", "/test/repo/c.md"],
    );
  });
});

describe.skipIf(skipped)(suiteName("the monore source"), () => {
  let harness: MonoreTestServer;
  let checkout = "";
  let server: string | undefined;
  const monore = (...args: string[]) => harness.monore(checkout, ...args);
  /** Writes `files` in the checkout and lands them as one changeset, its hash. */
  const land = (message: string, files: ReadonlyArray<string>) => {
    for (const file of files) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(checkout, file)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(checkout, file), `${message}\n`);
    }
    monore("commit", "-m", message);
    return landed(monore("land"));
  };
  const hashes = { first: "", watched: "", other: "", later: [] as Array<string> };

  beforeAll(async () => {
    harness = await startMonoreTestServer();
    harness.monore(harness.scratch, "--server", harness.address, "checkout", "/test/repo", "co");
    checkout = NodePath.join(harness.scratch, "co");
    // Outside a checkout, the CLI speaks to the server MONORE_SERVER names.
    server = process.env.MONORE_SERVER;
    process.env.MONORE_SERVER = harness.address;
    hashes.first = land("first", ["watched/a.md"]);
    hashes.watched = land("second\n\nits body", ["watched/a.md", "watched/sub/b.md", "other/c.md"]);
    hashes.other = land("elsewhere", ["other/c.md"]);
  });

  afterAll(() => {
    if (server === undefined) delete process.env.MONORE_SERVER;
    else process.env.MONORE_SERVER = server;
    harness?.stop();
  });

  /**
   * The source over the real CLI, its Get latests told by `pull`, and one subscription's events and
   * positions passed in queues; `logged` takes each `log` run once it ended, whatever it answered.
   * `page` reads the log in fewer changesets; `truncated` reads that changeset's diff as cut short.
   */
  const subscribe = (
    filter: unknown,
    cursor: string | undefined,
    options: { readonly page?: number; readonly truncated?: string } = {},
  ) =>
    Effect.gen(function* () {
      const listeners = new Set<() => void>();
      const logs = yield* Queue.unbounded<string>();
      const cli = MonoreCli.make(yield* VcsProcess.VcsProcess, Effect.succeed(MONORE!));
      const source = yield* MonoreSource.make(
        "monore@env-1",
        {
          cli: {
            ...cli,
            run: (input) =>
              Effect.map(cli.run(input), (output) =>
                options.truncated !== undefined && input.args.includes(options.truncated)
                  ? { ...output, stdoutTruncated: true }
                  : output,
              ),
            json: (input, schema) =>
              cli
                .json(input, schema)
                .pipe(Effect.ensuring(Queue.offer(logs, input.args.join(" ")))),
          },
          onPull: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
        options.page,
      ).pipe(
        Effect.provideService(
          VcsAutomaticFetchInterval.VcsAutomaticFetchInterval,
          Effect.succeed(Duration.minutes(5)),
        ),
      );
      const events = yield* Queue.unbounded<Delivered, Watchers.CursorLost>();
      const passed = yield* Queue.unbounded<string>();
      yield* source.subscribe({ star, directory: "/nowhere", filter, cursor }).pipe(
        Stream.runForEach((told) =>
          "_tag" in told ? Queue.offer(passed, told.id) : Queue.offer(events, told),
        ),
        Effect.catch((lost) => Queue.fail(events, lost)),
        Effect.forkScoped,
      );
      const pull = () => {
        for (const listener of listeners) listener();
      };
      return { events, pull, logged: Queue.take(logs), passed: Queue.take(passed) };
    });

  it.effect(
    "delivers each changeset under its prefix after the cursor, oldest first, on a pull and at the fetch interval",
    () =>
      Effect.gen(function* () {
        const { events, pull } = yield* subscribe({ under: "/test/repo/watched/" }, hashes.first);

        // From the cursor at once; the changeset under another prefix is none of its.
        const second = yield* Queue.take(events);
        assert.deepStrictEqual(
          { ...second, time: undefined },
          {
            id: hashes.watched,
            source: "monore@env-1",
            type: "monore.changed",
            subject: "/test/repo/watched/",
            time: undefined,
            data: {
              ref: "main",
              before: hashes.first,
              after: hashes.watched,
              paths: ["/test/repo/watched/a.md", "/test/repo/watched/sub/b.md"],
              author: (second.data as { readonly author: string }).author,
              message: "second\n\nits body",
            },
          },
        );
        assert.isFalse(Number.isNaN(Date.parse(second.time)));

        // A Get latest checks at once.
        const third = land("third", ["watched/sub/b.md"]);
        hashes.later.push(third);
        pull();
        const pulled = yield* Queue.take(events);
        assert.deepStrictEqual(
          [pulled.id, (pulled.data as { readonly before: string }).before],
          [third, hashes.other],
        );

        // With no pull, the fetch interval checks.
        const fourth = land("fourth", ["watched/d.md"]);
        const fifth = land("fifth", ["watched/e.md"]);
        hashes.later.push(fourth, fifth);
        for (let i = 0; i < 5; i++) yield* Effect.yieldNow;
        yield* TestClock.adjust("5 minutes");
        assert.deepStrictEqual(
          [(yield* Queue.take(events)).id, (yield* Queue.take(events)).id],
          [fourth, fifth],
        );
        assert.strictEqual(yield* Queue.size(events), 0);
      }).pipe(
        Effect.scoped,
        Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      ),
  );

  it.effect(
    "pages main's line back to the cursor, and loses a cursor main's line does not hold",
    () =>
      Effect.gen(function* () {
        const { events } = yield* subscribe({ under: "/test/repo/watched/" }, hashes.first, {
          page: 2,
        });
        const paged = [];
        for (let i = 0; i < 4; i++) paged.push((yield* Queue.take(events)).id);
        assert.deepStrictEqual(paged, [hashes.watched, ...hashes.later]);

        const lost = yield* subscribe(
          { under: "/test/repo/watched/" },
          `sha256:${"0".repeat(64)}`,
          { page: 2 },
        );
        const error = yield* Effect.flip(Queue.take(lost.events));
        assert.isTrue(isCursorLost(error));
        assert.match(
          (error as Watchers.CursorLost).message,
          /is no changeset of \/test\/repo\/watched\/'s history/,
        );

        // A diff too long to read loses the cursor past the changesets before it, which are told.
        const long = yield* subscribe({ under: "/test/repo/watched/" }, hashes.first, {
          truncated: hashes.later[0]!,
        });
        assert.strictEqual((yield* Queue.take(long.events)).id, hashes.watched);
        const cut = yield* Effect.flip(Queue.take(long.events));
        assert.match(
          (cut as Watchers.CursorLost).message,
          new RegExp(`^Changeset ${hashes.later[0]}'s diff under .* is longer than the 16 MiB`),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      ),
  );

  it.effect(
    "starts from now once, told as its start, and resumed from it gets what landed meanwhile",
    () =>
      Effect.gen(function* () {
        // A prefix nothing was written under: its start is before any changeset.
        const first = yield* Effect.scoped(
          Effect.gen(function* () {
            const { events, pull, logged } = yield* subscribe(
              { under: "/test/repo/none" },
              undefined,
            );
            // Its first read finds no history: monore refuses the path.
            assert.match(yield* logged, /^log --json -n 1 /);
            const landed = land("under none", ["none/x.md"]);
            pull();
            const event = yield* Queue.take(events);
            assert.deepStrictEqual(
              [event.id, event.subject, (event.data as { readonly paths: unknown }).paths],
              [landed, "/test/repo/none", ["/test/repo/none/x.md"]],
            );
            return landed;
          }),
        );
        // Another, unsubscribed after its start: resumed from it, it gets what landed meanwhile.
        const quiet = yield* Effect.scoped(
          Effect.gen(function* () {
            const { passed } = yield* subscribe({ under: "/test/repo/quiet" }, undefined);
            return yield* passed;
          }),
        );
        const meanwhile = land("while unsubscribed", ["quiet/y.md"]);
        const resumed = yield* subscribe({ under: "/test/repo/quiet" }, quiet);
        assert.strictEqual((yield* Queue.take(resumed.events)).id, meanwhile);
        // A prefix with history: its start is its newest changeset.
        const newest = yield* subscribe({ under: "/test/repo/none" }, undefined);
        assert.strictEqual(yield* newest.passed, first);
      }).pipe(
        Effect.scoped,
        Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      ),
  );
});
