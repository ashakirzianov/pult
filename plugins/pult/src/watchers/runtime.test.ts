import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Exit from "effect/Exit";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { Digest, Effect, FileSystem, Layer, Path, Rpc, RpcGroup, Schema, Stream } from "../host.ts";
import type { Star } from "../stars/stars.ts";
import { fakeServer } from "../stars/testing.ts";
import { fake } from "./derive/api.ts";
import { MonoreGroup } from "./package/monore.ts";
import { PultGroup } from "./package/pult.ts";
import * as Watchers from "./runtime.ts";
import type { Delivered, RecordEntry } from "./store.ts";
import * as Toolchain from "./toolchain.ts";
import { declarations, typecheck } from "./typecheck.ts";

/** The tests' event source, `test.ticks`: a filter of an optional tag, a number for data. */
const TestGroup = RpcGroup.make(
  Rpc.make("ticks", {
    payload: { tag: Schema.optional(Schema.String) },
    success: Schema.Struct({ n: Schema.Number }),
    stream: true,
  }),
);

/** The source as a watcher names it: made by hand as the package makes its own, since no package names it. */
const TICKS = `import type { EventSource } from "@pult/watcher";

export const ticks = (filter: { readonly tag?: string }) =>
  ({ [Symbol.for("pult/watcher/EventSource")]: true, type: "test.ticks", filter }) as unknown as EventSource<{
    readonly n: number;
  }>;
`;

/** Adds each event's \`n\` to \`seen\`, reading and writing it across several awaits, on two subscriptions. */
const COUNTER = `import { on, watcher } from "@pult/watcher";
import { ticks } from "./ticks.ts";

const add = async (n: number, state: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }) => {
  const seen = ((await state.get("seen")) as number | undefined) ?? 0;
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await state.set("seen", seen + n);
};

export default watcher([
  on(ticks({}), (event, { state }) => add(event.data.n, state)),
  on(ticks({ tag: "b" }), (event, { state }) => add(event.data.n, state)),
]);
`;

/** Throws for a negative \`n\`, never returns for zero, lists the models for two. */
const FAILING = `import { on, watcher } from "@pult/watcher";
import { ticks } from "./ticks.ts";

export default watcher({ deadline: "1 second" }, [
  on(ticks({}), async (event, { pult, state }) => {
    if (event.data.n < 0) throw new Error("a negative tick");
    if (event.data.n === 2) await pult.models.list();
    if (event.data.n === 0) {
      await state.set("hanging", true);
      await new Promise(() => {});
    }
  }),
]);
`;

/** Notes each failure of \`failing\` and each missed subscription, as \`<type> <subject> <attempt or subscription>\`, throwing after a missed one. */
const LISTEN = `import { on, pult, watcher } from "@pult/watcher";

const note = async (line: string, state: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }) => {
  const seen = ((await state.get("seen")) as Array<string> | undefined) ?? [];
  await state.set("seen", [...seen, line]);
};

export default watcher([
  on(pult.watchers.failed({ watcher: "failing" }), (event, { state }) =>
    note(\`\${event.type} \${event.subject} \${event.data.attempt}\`, state),
  ),
  on(pult.watchers.missed({}), async (event, { state }) => {
    await note(\`\${event.type} \${event.subject} \${event.data.subscription}\`, state);
    throw new Error("a listener's own failure");
  }),
]);
`;

/** Three inline tools: one stores the report under the task the launch bound and answers, one throws, one answers what its input says. */
const REPORTER = `import { on, Schema, tool, watcher } from "@pult/watcher";

const reportBack = tool("report_back", {
  description: "Reports a build's outcome.",
  input: Schema.Struct({ outcome: Schema.String }),
  bound: Schema.Struct({ task: Schema.String }),
});
const broken = tool("broken", { description: "Always fails.", input: Schema.Struct({}) });
const quiet = tool("quiet", {
  description: "Answers nothing, or the JSON it is given.",
  input: Schema.Struct({ json: Schema.optional(Schema.String) }),
});

export default watcher([
  on(reportBack, async (event, { state }) => {
    await state.set(event.data.task, event.data.outcome);
    return { stored: event.data.task, by: event.subject };
  }),
  on(broken, () => {
    throw new Error("broken on purpose");
  }),
  on(quiet, (event) => (event.data.json === undefined ? undefined : JSON.parse(event.data.json))),
]);
`;

const star = (root: string, form: Star["form"], id: string): Star => ({
  id,
  name: "",
  description: "",
  tint: "amber",
  created: "2026-11-01T00:00:00.000Z",
  defaultChannel: "main",
  root,
  form,
  projectId: ProjectId.make("project-1"),
});

/**
 * A bundle and a folder Star over a fake server and the runtime over the test source. `start` runs a
 * runtime in a scope of its own, `stop` closes it as a restart would; `after(milestone, n)` waits for
 * the `n`th `wrote <file>` (an aside counted as its target once moved in), `removed <file>`, `subscribed` or `ended`.
 */
const harness = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse("2026-12-04T08:00:00Z"));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* fakeServer;
  const bundle = star(path.join(server.directory, "bundle"), "bundle", "star-1");
  const folder = star(path.join(server.directory, "folder"), "folder", "star-2");
  /** The Stars the runtime lists; a test adds one as its creation would. */
  const listed: Array<Star> = [bundle, folder];
  const milestones = yield* Queue.unbounded<string>();
  const reached = new Map<string, number>();
  const after = (milestone: string, count: number) =>
    Effect.gen(function* () {
      while ((reached.get(milestone) ?? 0) < count) {
        const next = yield* Queue.take(milestones);
        reached.set(next, (reached.get(next) ?? 0) + 1);
      }
    });
  const watchedFs: FileSystem.FileSystem = {
    ...fs,
    // A file written aside is written once it is moved in, where a reader sees it.
    writeFileString: (file, data, options) =>
      Effect.tap(fs.writeFileString(file, data, options), () =>
        file.endsWith(".tmp") ? Effect.void : Queue.offer(milestones, `wrote ${file}`),
      ),
    rename: (from, to) =>
      Effect.tap(fs.rename(from, to), () =>
        from.endsWith(".tmp") ? Queue.offer(milestones, `wrote ${to}`) : Effect.void,
      ),
    remove: (file, options) =>
      Effect.tap(fs.remove(file, options), () => Queue.offer(milestones, `removed ${file}`)),
  };
  const subscriptions: Array<{
    readonly filter: unknown;
    readonly cursor: string | undefined;
    readonly queue: Queue.Queue<Watchers.Told, Watchers.CursorLost>;
  }> = [];
  const ticks = Watchers.source("test", TestGroup, "ticks", ({ filter, cursor }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<Watchers.Told, Watchers.CursorLost>();
        subscriptions.push({ filter, cursor, queue });
        yield* Queue.offer(milestones, "subscribed");
        return Stream.fromQueue(queue).pipe(Stream.ensuring(Queue.offer(milestones, "ended")));
      }),
    ),
  );
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | Digest.Digest>();
  /** Each handler's run's caller, in the order they ran. */
  const callers: Array<Watchers.Caller> = [];
  const apis: Watchers.Apis = (caller, recorder) => {
    callers.push(caller);
    return {
      pult: fake("pult", PultGroup, { "models.list": () => [] }, recorder),
      monore: fake("monore", MonoreGroup, {}, recorder),
    };
  };
  /** Each version's inline tools as it started to run, by its watcher. */
  const running: Array<readonly [string, ReadonlyArray<string>]> = [];
  const told = (_star: Star, watcher: string, tools: ReadonlyArray<Watchers.InlineTool>) =>
    Effect.andThen(
      Effect.sync(() => running.push([watcher, tools.map((each) => each.name)])),
      Queue.offer(milestones, "running"),
    );
  let scope: Scope.Closeable | undefined;
  let runtime: Watchers.Runtime | undefined;
  const start = Effect.gen(function* () {
    scope = yield* Scope.make();
    runtime = yield* Watchers.make(
      { list: Effect.sync(() => [...listed]) },
      [ticks],
      apis,
      told,
    ).pipe(
      Effect.provide(server.layer),
      Scope.provide(scope),
      Effect.provideService(FileSystem.FileSystem, watchedFs),
    );
  }).pipe(Effect.provideContext(services));
  const stop = Effect.suspend(() => Scope.close(scope!, Exit.void));
  yield* start;
  yield* Effect.addFinalizer(() => stop);
  const directory = runtime!.directory;

  const write = (root: string, file: string, text: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true });
      yield* fs.writeFileString(path.join(root, file), text);
    });
  const readLines = <A>(file: string) =>
    Effect.gen(function* () {
      if (!(yield* fs.exists(file))) return [];
      const text = yield* fs.readFileString(file);
      return text
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as A);
    });
  const records = (name: string) =>
    readLines<RecordEntry>(path.join(directory, bundle.id, name, "record.jsonl"));
  const failures = readLines<Delivered>(path.join(directory, bundle.id, "failures.jsonl"));
  const json = (file: string) =>
    Effect.map(fs.readFileString(file), (text) => JSON.parse(text) as Record<string, unknown>);
  /** The latest subscription of filter `{}`, or `{ tag }`: subscriptions start in no set order. */
  const latest = (tag?: string) => {
    const found = subscriptions.findLast(
      (each) => (each.filter as { readonly tag?: string }).tag === tag,
    );
    if (found === undefined) throw new Error(`No subscription of ${tag ?? "no tag"}.`);
    return found;
  };
  /** The `wrote` milestone of a watcher's file, `star-1/<name>/<file>`, or of the Star's failures. */
  const wrote = (file: string) => `wrote ${path.join(directory, bundle.id, file)}`;
  let ids = 0;
  const tick = (n: unknown, id = `e${++ids}`): Delivered => ({
    id,
    source: "test@env-1",
    type: "test.ticks",
    subject: "a tick",
    time: "2026-12-04T08:00:00.000Z",
    data: { n },
  });
  /** A batch from the watch of the bundle Star's folder, then the quiet that lets the pass read it. */
  const changed = (paths: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const watch = server.watches.findLast((each) => each.cwd === bundle.root);
      if (watch === undefined) return yield* Effect.die(new Error("no watch"));
      yield* Queue.offer(watch.queue, {
        changes: paths.map((each) => ({ path: each, kind: "changed" as const })),
        truncated: false,
      });
      yield* Effect.yieldNow;
      yield* TestClock.adjust("2 seconds");
    });
  return {
    fs,
    path,
    bundle,
    folder,
    listed,
    subscriptions,
    callers,
    latest,
    directory,
    start,
    stop,
    pass: Effect.suspend(() => runtime!.pass),
    list: Effect.suspend(() => runtime!.list),
    call: (request: Watchers.ToolCall) => Effect.suspend(() => runtime!.call(request)),
    running,
    write,
    records,
    failures,
    json,
    after,
    wrote,
    tick,
    changed,
  };
}).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

describe("the watcher runtime", () => {
  it.effect(
    "runs a bundle Star's watcher, one handler at a time, recording each event and moving its cursors",
    () =>
      Effect.gen(function* () {
        const h = yield* harness;
        yield* h.write(h.bundle.root, "count.watcher/ticks.ts", TICKS);
        yield* h.write(h.bundle.root, "count.watcher/main.ts", COUNTER);
        // A folder Star's watcher gets no runtime.
        yield* h.write(h.folder.root, "count.watcher/ticks.ts", TICKS);
        yield* h.write(h.folder.root, "count.watcher/main.ts", COUNTER);
        yield* h.pass;
        yield* h.after("subscribed", 2);
        assert.deepStrictEqual(
          [h.latest(), h.latest("b")].map(({ filter, cursor }) => ({ filter, cursor })),
          [
            { filter: {}, cursor: undefined },
            { filter: { tag: "b" }, cursor: undefined },
          ],
        );

        for (const n of [1, 2, 3])
          for (const tag of [undefined, "b"])
            yield* Queue.offer(h.latest(tag).queue, h.tick(n, `t${n}-${tag ?? "all"}`));
        yield* h.after(h.wrote("count/cursors.json"), 6);
        const files = h.path.join(h.directory, h.bundle.id, "count");
        // Run one at a time, no handler's read-and-write lost another's.
        assert.deepStrictEqual(yield* h.json(h.path.join(files, "state.json")), { seen: 12 });
        const entries = yield* h.records("count");
        assert.deepStrictEqual(
          entries.map((entry) => [entry.outcome, entry.calls.map((call) => call.call)]),
          Array.from({ length: 6 }, () => ["returned", ["state.get", "state.set"]]),
        );
        // The hash of its Star, its name and its files alone, its Star having no lib/.
        assert.strictEqual(entries[0]!.version, "0b3a1b0f9684ae6b");
        assert.deepStrictEqual(entries[0]!.calls[1], {
          call: "state.set",
          input: { key: "seen", value: 1 },
          outcome: "success",
          result: null,
        });
        assert.deepStrictEqual(yield* h.json(h.path.join(files, "cursors.json")), {
          "test.ticks {}": "t3-all",
          'test.ticks {"tag":"b"}': "t3-b",
        });
        assert.isFalse(yield* h.fs.exists(h.path.join(h.directory, h.folder.id)));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "raises a failure event for a throw and a timeout, counting attempts, redelivers one, and refuses data its source does not send",
    () =>
      Effect.gen(function* () {
        const h = yield* harness;
        yield* h.write(h.bundle.root, "failing.watcher/ticks.ts", TICKS);
        yield* h.write(h.bundle.root, "failing.watcher/main.ts", FAILING);
        yield* h.pass;
        yield* h.after("subscribed", 1);
        const queue = h.latest().queue;

        // Delivered twice, as a source does again after a restart before its cursor moved.
        yield* Queue.offer(queue, h.tick(-1, "neg"));
        yield* Queue.offer(queue, h.tick(-1, "neg"));
        yield* h.after(h.wrote("failures.jsonl"), 2);
        const threw = yield* h.failures;
        assert.deepStrictEqual(
          threw.map((event) => [event.type, event.subject, event.source]),
          [
            ["pult.watchers.failed", "failing", "pult@env-1"],
            ["pult.watchers.failed", "failing", "pult@env-1"],
          ],
        );
        const data = threw.map((event) => event.data as Record<string, unknown>);
        assert.deepStrictEqual(
          data.map(({ kind, attempt, error, star }) => ({ kind, attempt, error, star })),
          [
            { kind: "threw", attempt: 1, error: "Error: a negative tick", star: "star-1" },
            { kind: "threw", attempt: 2, error: "Error: a negative tick", star: "star-1" },
          ],
        );
        assert.strictEqual((data[0]!.event as Delivered).id, "neg");

        yield* Queue.offer(queue, h.tick(0, "zero"));
        // The hanging handler has begun.
        yield* h.after(h.wrote("failing/state.json"), 1);
        yield* TestClock.adjust("1 second");
        yield* h.after(h.wrote("failures.jsonl"), 3);
        const timedOut = (yield* h.failures)[2]!.data as Record<string, unknown>;
        assert.strictEqual(timedOut.kind, "timedOut");
        assert.strictEqual(timedOut.error, "It ran past its deadline, 1s.");

        // Redelivered, the failed event runs again out of order, its attempt counted, and leaves the
        // cursor: the next cursor written is the next event's.
        const caller = h.callers.findLast((each) => each.watcher === "failing")!;
        yield* caller.redeliver(threw[0]!.id);
        yield* h.after(h.wrote("failures.jsonl"), 4);
        const again = (yield* h.failures)[3]!.data as Record<string, unknown>;
        assert.deepStrictEqual([again.kind, again.attempt], ["threw", 3]);
        const missing = yield* Effect.flip(caller.redeliver("no-such-failure"));
        assert.strictEqual(missing._tag, "NotFound");

        yield* Queue.offer(queue, h.tick("one", "word"));
        yield* h.after(h.wrote("failing/cursors.json"), 4);
        const refused = (yield* h.records("failing"))[4]!;
        assert.strictEqual(refused.outcome, "refused");
        assert.strictEqual(refused.calls.length, 0);
        assert.strictEqual((yield* h.failures).length, 4);

        // A call of the API is recorded with the state's.
        yield* Queue.offer(queue, h.tick(2, "two"));
        yield* h.after(h.wrote("failing/cursors.json"), 5);
        const records = yield* h.records("failing");
        assert.deepStrictEqual(
          records.map((entry) => entry.outcome),
          ["threw", "threw", "timedOut", "threw", "refused", "returned"],
        );
        assert.deepStrictEqual(
          records[5]!.calls.map((call) => [call.call, call.outcome]),
          [["pult.models.list", "success"]],
        );
        assert.deepStrictEqual(
          yield* h.json(h.path.join(h.directory, h.bundle.id, "failing", "cursors.json")),
          {
            "test.ticks {}": "two",
          },
        );

        // pult_watcher_list's view: the watcher's last five failures.
        yield* Queue.offer(queue, h.tick(-1, "neg-2"));
        yield* Queue.offer(queue, h.tick(-1, "neg-3"));
        yield* h.after(h.wrote("failures.jsonl"), 6);
        assert.deepStrictEqual(
          (yield* h.list).watchers.find((each) => each.name === "failing")!.failures,
          (yield* h.failures).slice(-5),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "answers an inline tool's call while the thread waits, recording it, and never redelivers it",
    () =>
      Effect.gen(function* () {
        const h = yield* harness;
        yield* h.write(h.bundle.root, "reporter.watcher/main.ts", REPORTER);
        yield* h.pass;
        yield* h.after("running", 1);
        assert.deepStrictEqual(h.running, [["reporter", ["report_back", "broken", "quiet"]]]);
        const call = (tool: string, input: unknown, bound: unknown = {}) =>
          h.call({ star: "star-1", watcher: "reporter", tool, threadId: "thread-1", input, bound });
        /** Why a call has no answer. */
        const refusal = (tool: string, input: unknown) =>
          Effect.flip(Effect.asVoid(call(tool, input)));

        // The handler's return is the answer; the event carries the input and what the launch bound.
        assert.deepStrictEqual(yield* call("report_back", { outcome: "green" }, { task: "t-1" }), {
          stored: "t-1",
          by: "thread-1",
        });
        const files = h.path.join(h.directory, h.bundle.id, "reporter");
        assert.deepStrictEqual(yield* h.json(h.path.join(files, "state.json")), { "t-1": "green" });
        const [answered] = yield* h.records("reporter");
        assert.deepStrictEqual(
          {
            subscription: answered!.subscription,
            type: answered!.event.type,
            subject: answered!.event.subject,
            data: answered!.event.data,
            outcome: answered!.outcome,
            result: answered!.result,
            calls: answered!.calls.map((each) => each.call),
          },
          {
            subscription: "tool report_back",
            type: "pult.tool.report_back",
            subject: "thread-1",
            data: { outcome: "green", task: "t-1" },
            outcome: "returned",
            result: { stored: "t-1", by: "thread-1" },
            calls: ["state.set"],
          },
        );
        // A call has no cursor.
        assert.isFalse(yield* h.fs.exists(h.path.join(files, "cursors.json")));

        // A throw is the thread's error at once, and its failure event is raised still.
        assert.strictEqual(yield* refusal("broken", {}), "Error: broken on purpose");
        const [failed] = yield* h.failures;
        assert.deepStrictEqual(
          [failed!.type, (failed!.data as { readonly kind: string }).kind],
          ["pult.watchers.failed", "threw"],
        );
        // Never redelivered: the thread calls again.
        const caller = h.callers.findLast((each) => each.watcher === "reporter")!;
        assert.deepStrictEqual(caller.tools.has("report_back"), true);
        const redelivery = yield* Effect.flip(caller.redeliver(failed!.id));
        assert.strictEqual(redelivery.message, "An inline tool's call is never redelivered.");

        // A result is a JSON object: nothing returned answers `{}`, anything else is the handler's failure.
        assert.deepStrictEqual(yield* call("quiet", {}), {});
        assert.strictEqual(
          yield* refusal("quiet", { json: '"words"' }),
          "Its return is no JSON object, which a tool's result must be.",
        );

        // A tool the running version no longer declares answers so, and raises its failure too.
        assert.strictEqual(
          yield* refusal("gone", {}),
          "The watcher reporter's running version no longer declares the tool gone.",
        );
        assert.strictEqual((yield* h.failures).length, 3);
        assert.deepStrictEqual(
          (yield* h.records("reporter")).map((entry) => [entry.subscription, entry.outcome]),
          [
            ["tool report_back", "returned"],
            ["tool broken", "threw"],
            ["tool quiet", "returned"],
            ["tool quiet", "threw"],
            ["tool gone", "threw"],
          ],
        );
        assert.match(
          yield* Effect.flip(
            Effect.asVoid(
              h.call({
                star: "star-1",
                watcher: "nobody",
                tool: "x",
                threadId: "t",
                input: {},
                bound: {},
              }),
            ),
          ),
          /^The watcher nobody is not running/,
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps the last good version when an edit does not load, across a restart; enabled: false and watchers-off stop it",
    () =>
      Effect.gen(function* () {
        const h = yield* harness;
        yield* h.write(h.bundle.root, "count.watcher/ticks.ts", TICKS);
        yield* h.write(h.bundle.root, "count.watcher/main.ts", COUNTER);
        yield* h.pass;
        yield* h.after("subscribed", 2);
        yield* Queue.offer(h.latest().queue, h.tick(1, "first"));
        yield* h.after(h.wrote("count/cursors.json"), 1);
        const good = (yield* h.records("count"))[0]!.version;

        // Beyond the fence: Node's modules are no watcher's.
        yield* h.write(
          h.bundle.root,
          "count.watcher/main.ts",
          `import { readFileSync } from "node:fs";\n${COUNTER}\nreadFileSync;\n`,
        );
        yield* h.changed(["count.watcher/main.ts"]);
        yield* h.pass;
        yield* h.after(h.wrote("failures.jsonl"), 1);
        const [failed] = yield* h.failures;
        assert.strictEqual(failed!.type, "pult.watchers.loadFailed");
        const data = failed!.data as Record<string, string>;
        assert.strictEqual(data.running, good);
        assert.match(data.error!, /does not typecheck[\s\S]*node:fs/);
        // pult_watcher_list's view: the good version runs, the newest files' refusal beside it.
        const listed = (yield* h.list).watchers.find((each) => each.name === "count")!;
        assert.deepStrictEqual(
          {
            star: listed.star.id,
            enabled: listed.enabled,
            running: listed.running,
            refused: listed.refused,
          },
          {
            star: "star-1",
            enabled: true,
            running: good,
            refused: { version: data.version!, error: data.error! },
          },
        );
        assert.deepStrictEqual(
          [listed.folder, listed.state, listed.record],
          [
            h.path.join(h.bundle.root, "count.watcher"),
            h.path.join(h.directory, h.bundle.id, "count", "state.json"),
            h.path.join(h.directory, h.bundle.id, "count", "record.jsonl"),
          ],
        );
        assert.deepStrictEqual(listed.failures, [failed!]);
        assert.strictEqual(h.subscriptions.length, 2);
        yield* Queue.offer(h.latest().queue, h.tick(1, "second"));
        yield* h.after(h.wrote("count/cursors.json"), 2);
        assert.strictEqual((yield* h.records("count"))[1]!.version, good);
        // Its failed load is raised once.
        yield* TestClock.adjust("10 minutes");
        yield* h.pass;

        yield* h.stop;
        yield* h.start;
        yield* h.pass;
        yield* h.after("subscribed", 4);
        assert.deepStrictEqual([h.latest().cursor, h.latest("b").cursor], ["second", undefined]);
        assert.strictEqual((yield* h.failures).length, 1);
        const restarted = (yield* h.list).watchers.find((each) => each.name === "count")!;
        assert.deepStrictEqual(
          [restarted.running, restarted.refused?.version],
          [good, data.version],
        );

        const cursors = h.path.join(h.directory, h.bundle.id, "count", "cursors.json");
        yield* h.write(h.bundle.root, "count.watcher/bundle.md", "---\nenabled: false\n---\n");
        yield* h.changed(["count.watcher/bundle.md"]);
        yield* h.pass;
        // Two ended at the restart.
        yield* h.after("ended", 4);
        assert.deepStrictEqual(yield* h.json(cursors), { "test.ticks {}": "second" });
        const switchedOff = (yield* h.list).watchers.find((each) => each.name === "count")!;
        assert.deepStrictEqual(
          [switchedOff.enabled, switchedOff.running, switchedOff.refused],
          [false, null, null],
        );

        yield* h.fs.remove(h.path.join(h.bundle.root, "count.watcher", "bundle.md"));
        yield* h.changed(["count.watcher/bundle.md"]);
        yield* h.pass;
        yield* h.after("subscribed", 6);
        assert.strictEqual(h.latest().cursor, "second");

        const off = h.path.join(h.path.dirname(h.directory), "watchers-off");
        yield* h.fs.writeFileString(off, "");
        yield* h.pass;
        yield* h.after("ended", 6);
        assert.strictEqual((yield* h.list).off, true);
        yield* h.fs.remove(off);
        yield* h.pass;
        yield* h.after("subscribed", 8);

        // Removed, its cursors go and its state stays; put back, it starts from now.
        const folder = h.path.join(h.bundle.root, "count.watcher");
        const aside = h.path.join(h.path.dirname(h.bundle.root), "count.watcher");
        yield* h.fs.rename(folder, aside);
        yield* h.changed(["count.watcher"]);
        yield* h.pass;
        yield* h.after(`removed ${cursors}`, 1);
        assert.isFalse((yield* h.list).watchers.some((each) => each.name === "count"));
        assert.deepStrictEqual(
          yield* h.json(h.path.join(h.directory, h.bundle.id, "count", "state.json")),
          { seen: 2 },
        );
        yield* h.fs.rename(aside, folder);
        yield* h.changed(["count.watcher"]);
        yield* h.pass;
        yield* h.after("subscribed", 10);
        assert.strictEqual(h.latest().cursor, undefined);

        // A bundle Star created since the last read is read once it has been quiet, with no change told.
        const created = star(
          h.path.join(h.path.dirname(h.bundle.root), "created"),
          "bundle",
          "star-3",
        );
        yield* h.write(created.root, "count.watcher/ticks.ts", TICKS);
        yield* h.write(created.root, "count.watcher/main.ts", COUNTER);
        h.listed.push(created);
        yield* h.pass;
        assert.isFalse((yield* h.list).watchers.some((each) => each.star.id === "star-3"));
        yield* TestClock.adjust("2 seconds");
        yield* h.pass;
        yield* h.after("subscribed", 12);
        assert.isTrue(
          (yield* h.list).watchers.some(
            (each) => each.star.id === "star-3" && each.running !== null,
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "loads every watcher of a Star again when its lib/ changes, each keeping its last good version",
    () =>
      Effect.gen(function* () {
        const h = yield* harness;
        // `one` stores lib's step, `two` lib's label; both import lib's source of ticks.
        const watcherOf = (
          name: string,
          tag: string,
        ) => `import { on, watcher } from "@pult/watcher";
import { ticks } from "../lib/ticks.ts";
import { ${name} } from "../lib/${name}.ts";

export default watcher([on(ticks({ tag: "${tag}" }), (_event, { state }) => state.set("seen", ${name}))]);
`;
        yield* h.write(h.bundle.root, "lib/ticks.ts", TICKS);
        yield* h.write(h.bundle.root, "lib/step.ts", "export const step = 1;\n");
        yield* h.write(h.bundle.root, "lib/label.ts", "export const label = 'first';\n");
        yield* h.write(h.bundle.root, "one.watcher/main.ts", watcherOf("step", "a"));
        yield* h.write(h.bundle.root, "two.watcher/main.ts", watcherOf("label", "b"));
        yield* h.pass;
        yield* h.after("subscribed", 2);
        /** The version each watcher runs, by its name. */
        const running = Effect.map(h.list, ({ watchers }) =>
          Object.fromEntries(watchers.map((each) => [each.name, each.running])),
        );
        const { one: one1, two: two1 } = yield* running;
        // The version holds the watcher's folder by its name, lib/ beside it.
        const versions = h.path.join(h.directory, "versions");
        assert.isTrue(
          yield* h.fs.exists(h.path.join(versions, one1!, "one.watcher", "main.ts")),
          "one's version holds its folder",
        );
        assert.isTrue(yield* h.fs.exists(h.path.join(versions, one1!, "lib", "step.ts")));
        const seen = (name: string, tag: string, id: string) =>
          Effect.gen(function* () {
            yield* Queue.offer(h.latest(tag).queue, h.tick(1, id));
            yield* h.after(h.wrote(`${name}/cursors.json`), 1);
            return (yield* h.json(h.path.join(h.directory, h.bundle.id, name, "state.json"))).seen;
          });

        // An edit to lib/ that one file of it changes loads both watchers again.
        yield* h.write(h.bundle.root, "lib/step.ts", "export const step = 2;\n");
        yield* h.changed(["lib/step.ts"]);
        yield* h.pass;
        yield* h.after("subscribed", 4);
        const { one: one2, two: two2 } = yield* running;
        assert.notInclude([one1, two1], one2);
        assert.notInclude([one1, two1], two2);
        assert.strictEqual(yield* seen("one", "a", "a1"), 2);

        // An edit only `two` loads: `one` keeps its last good version, its failed load raised.
        yield* h.write(h.bundle.root, "lib/step.ts", "export const stride = 3;\n");
        yield* h.write(h.bundle.root, "lib/label.ts", "export const label = 'second';\n");
        yield* h.changed(["lib/step.ts", "lib/label.ts"]);
        yield* h.pass;
        yield* h.after(h.wrote("failures.jsonl"), 1);
        yield* h.after("subscribed", 5);
        const [failed] = yield* h.failures;
        const data = failed!.data as Record<string, string>;
        assert.deepStrictEqual(
          [failed!.type, data.watcher, data.running],
          ["pult.watchers.loadFailed", "one", one2],
        );
        assert.match(
          data.error!,
          /does not typecheck:\nmain\.ts\(3,10\): error TS2305: [^\n]*'step'/,
        );
        const { one: one3, two: two3 } = yield* running;
        assert.strictEqual(one3, one2);
        assert.notStrictEqual(two3, two2);
        assert.strictEqual(yield* seen("two", "b", "b1"), "second");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "hands failures to another watcher from its cursor, and raises missed for a lost cursor, subscribing from now",
    () => {
      const warnings: Array<unknown> = [];
      const logger = Logger.make(({ message, logLevel }) => {
        const [text, fields] = Array.isArray(message) ? message : [message];
        if (
          logLevel === "Warn" &&
          typeof text === "string" &&
          text.startsWith("A watcher's folder is skipped")
        )
          warnings.push(fields);
      });
      return Effect.gen(function* () {
        const h = yield* harness;
        yield* h.write(h.bundle.root, "failing.watcher/ticks.ts", TICKS);
        yield* h.write(h.bundle.root, "failing.watcher/main.ts", FAILING);
        yield* h.write(h.bundle.root, "listen.watcher/main.ts", LISTEN);
        // No watcher's name: it names no file of the runtime's.
        yield* h.write(h.bundle.root, "two words.watcher/main.ts", LISTEN);
        // A cursor the Star's failures no longer hold reads all they keep, so none raised before the
        // subscription began is lost to the race between the two watchers' starts.
        const listened = h.path.join(h.directory, h.bundle.id, "listen");
        yield* h.write(
          listened,
          "cursors.json",
          JSON.stringify({
            'pult.watchers.failed {"watcher":"failing"}': "trimmed",
            "pult.watchers.missed {}": "trimmed",
          }),
        );
        yield* h.pass;
        yield* h.after("subscribed", 1);
        assert.deepStrictEqual(warnings, [
          { folder: h.path.join(h.bundle.root, "two words.watcher") },
        ]);

        yield* Queue.offer(h.latest().queue, h.tick(-1, "neg"));
        yield* h.after(h.wrote("listen/cursors.json"), 1);
        yield* Queue.fail(
          h.latest().queue,
          new Watchers.CursorLost({ message: "Its cursor is older than the source keeps." }),
        );
        // Subscribed again at once, from now.
        yield* h.after("subscribed", 2);
        assert.strictEqual(h.latest().cursor, undefined);
        yield* h.after(h.wrote("listen/cursors.json"), 2);
        assert.deepStrictEqual(
          yield* h.json(h.path.join(h.directory, h.bundle.id, "failing", "cursors.json")),
          {},
        );
        const [, missed] = yield* h.failures;
        assert.strictEqual(missed!.type, "pult.watchers.missed");
        assert.deepStrictEqual(missed!.data, {
          star: "star-1",
          watcher: "failing",
          subscription: "test.ticks {}",
          error: "Its cursor is older than the source keeps.",
        });

        // Across a restart, the listener resumes after its cursors: what it handled comes no more.
        yield* h.stop;
        yield* h.start;
        yield* h.pass;
        yield* h.after("subscribed", 3);
        yield* Queue.offer(h.latest().queue, h.tick(-2, "neg2"));
        yield* h.after(h.wrote("listen/cursors.json"), 3);
        assert.deepStrictEqual(yield* h.json(h.path.join(listened, "state.json")), {
          seen: [
            "pult.watchers.failed failing 1",
            "pult.watchers.missed failing test.ticks {}",
            "pult.watchers.failed failing 1",
          ],
        });
        // A handler of failures raises none of its own: its throw is in its record alone.
        assert.strictEqual((yield* h.failures).length, 3);
        assert.deepStrictEqual(
          (yield* h.records("listen")).map((entry) => entry.outcome),
          ["returned", "threw", "returned"],
        );
      }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
    },
  );

  it.effect(
    "moves the cursor to a position its source passed, never past an event whose handler has not finished",
    () =>
      Effect.gen(function* () {
        const h = yield* harness;
        yield* h.write(h.bundle.root, "failing.watcher/ticks.ts", TICKS);
        yield* h.write(h.bundle.root, "failing.watcher/main.ts", FAILING);
        yield* h.pass;
        yield* h.after("subscribed", 1);
        const cursors = h.path.join(h.directory, h.bundle.id, "failing", "cursors.json");
        // Passed with nothing to deliver: the cursor moves, no handler runs, nothing is recorded.
        yield* Queue.offer(h.latest().queue, Watchers.passed("p1"));
        // A matched event, then a position past it: stopped mid-handler, the cursor is before the event.
        yield* Queue.offer(h.latest().queue, h.tick(0, "zero"));
        yield* Queue.offer(h.latest().queue, Watchers.passed("p2"));
        // The hanging handler has begun, so the move to p1 before it has ended.
        yield* h.after(h.wrote("failing/state.json"), 1);
        assert.deepStrictEqual(yield* h.json(cursors), { "test.ticks {}": "p1" });
        assert.deepStrictEqual(yield* h.records("failing"), []);
        yield* h.stop;
        assert.deepStrictEqual(yield* h.json(cursors), { "test.ticks {}": "p1" });
        yield* h.start;
        yield* h.pass;
        yield* h.after("subscribed", 2);
        assert.strictEqual(h.latest().cursor, "p1");
      }).pipe(Effect.scoped),
  );
});

describe("the typecheck", () => {
  it.effect(
    "refuses a version reaching beyond its files, by a reference or a ../ import, and lib/ reaching beyond lib/",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const toolchain = yield* Toolchain.load();
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "pult-watcher-typecheck-" });
        const version = path.join(tmp, "version");
        yield* fs.makeDirectory(version);
        yield* fs.writeFileString(path.join(version, "package.json"), '{ "type": "module" }\n');
        yield* fs.writeFileString(path.join(tmp, "outside.ts"), "export const x = 1;\n");
        const nodeTypes = path.join(toolchain.effectRoot, "..", "@types", "node", "index.d.ts");
        yield* fs.writeFileString(
          path.join(version, "main.ts"),
          [
            `/// <reference path="${nodeTypes}" />`,
            'import { readFileSync } from "node:fs";',
            'import { x } from "../outside.ts";',
            'import { watcher } from "@pult/watcher";',
            "readFileSync;",
            "x;",
            "export default watcher([]);",
            "",
          ].join("\n"),
        );
        const diagnostics = typecheck(toolchain, version);
        assert.match(
          diagnostics,
          /main\.ts\(3,19\): error TS2307: Cannot find module '\.\.\/outside\.ts'/,
        );
        assert.match(diagnostics, /It reaches .*@types\/node\/index\.d\.ts, beyond its own files/);

        // A version holding its Star's lib/ beside the watcher's folder: the watcher imports from lib/,
        // and lib/ only from itself and @pult/watcher.
        const beside = path.join(tmp, "beside");
        const files: Record<string, string> = {
          "package.json": '{ "type": "module" }\n',
          "w.watcher/main.ts": [
            'import { watcher } from "@pult/watcher";',
            'import { model } from "../lib/model.ts";',
            "model;",
            "export default watcher([]);",
            "",
          ].join("\n"),
          "w.watcher/own.ts": "export const own = 1;\n",
          "lib/model.ts": [
            'import { Schema } from "@pult/watcher";',
            'import { usable } from "./usable.ts";',
            'import { own } from "../w.watcher/own.ts";',
            'import { readFileSync } from "node:fs";',
            "export const model = [Schema.String, usable, own, readFileSync];",
            "",
          ].join("\n"),
          "lib/usable.ts": "export const usable = true;\n",
        };
        for (const [file, text] of Object.entries(files)) {
          yield* fs.makeDirectory(path.dirname(path.join(beside, file)), { recursive: true });
          yield* fs.writeFileString(path.join(beside, file), text);
        }
        const fenced = typecheck(toolchain, beside, path.join(beside, "w.watcher"));
        assert.deepStrictEqual(
          fenced
            .split("\n")
            .filter((line) => line.includes("error"))
            .map((line) => line.replace(/\(\d+,\d+\)[^']*'([^']*)'.*/, " $1")),
          ["../lib/model.ts ../w.watcher/own.ts", "../lib/model.ts node:fs"],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "ships the package, which typechecks, Effect's declarations it reaches and the libraries",
    () =>
      Effect.gen(function* () {
        const toolchain = yield* Toolchain.load();
        const { diagnostics, files, libs } = declarations(toolchain);
        assert.include(libs, `${toolchain.libDir}/lib.es2024.d.ts`);
        assert.deepStrictEqual(
          libs.filter(
            (lib) => !/^lib\.[\w.]+\.d\.ts$/.test(lib.slice(toolchain.libDir.length + 1)),
          ),
          [],
        );
        assert.strictEqual(diagnostics, "");
        const packageDir = toolchain.packageEntry.slice(0, -"/index.ts".length);
        const outside = files.filter(
          (file) => !file.startsWith(`${packageDir}/`) && !file.includes("/node_modules/effect/"),
        );
        assert.deepStrictEqual(outside, []);
        assert.isTrue(files.includes(toolchain.packageEntry));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
