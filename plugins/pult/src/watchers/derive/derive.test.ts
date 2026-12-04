import { assert, describe, it } from "@effect/vitest";

import { DateTime, Effect, OpenRpc, Rpc, RpcGroup, Schema } from "../../host.ts";
import * as Derive from "./api.ts";
import { MonoreGroup } from "../package/monore.ts";
import { PultGroup } from "../package/pult.ts";
import { reference } from "./reference.ts";

class ThreadNotFound extends Schema.TaggedError<ThreadNotFound>()("ThreadNotFound", {
  id: Schema.String,
}) {}

interface Entry {
  readonly name: string;
  readonly meta: { readonly [key: string]: string };
  readonly children: ReadonlyArray<Entry>;
}
const Entry: Schema.Codec<Entry> = Schema.Struct({
  name: Schema.String,
  meta: Schema.Record(Schema.String, Schema.String),
  children: Schema.Array(Schema.suspend((): Schema.Codec<Entry> => Entry)),
}).annotate({ identifier: "Entry" });

/** A toy extension's group: calls under two namespaces and at the top, and one event source. */
const Toy = RpcGroup.make(
  Rpc.make("threads.launch", {
    payload: {
      key: Schema.String,
      prompt: Schema.String.annotate({ description: "The first message." }),
      tags: Schema.optional(Schema.Array(Schema.String)),
    },
    // Encoded as a string, so the record shows the Schema's encoding.
    success: Schema.Struct({ id: Schema.String, turns: Schema.NumberFromString }),
  }).annotate(OpenRpc.Description, "Launch a thread, once per key."),
  Rpc.make("threads.get", {
    payload: { id: Schema.String },
    success: Schema.Struct({
      id: Schema.String,
      status: Schema.Literals(["idle", "running"]),
      // Neither side is JSON: the record takes its JSON codec's.
      created: Schema.DateTimeUtc,
    }),
    error: ThreadNotFound,
  }),
  Rpc.make("threads.archive", { payload: { id: Schema.String } }),
  Rpc.make("models", { success: Schema.Array(Schema.String) }),
  Rpc.make("files.tree", { payload: { path: Schema.String }, success: Entry }),
  Rpc.make("changed", {
    payload: { under: Schema.String },
    success: Schema.Struct({ ref: Schema.String, paths: Schema.Array(Schema.String) }),
    stream: true,
  }),
);

type Toy = RpcGroup.Rpcs<typeof Toy>;

const handlers: Derive.Handlers<Toy> = {
  "threads.launch": (input) => Effect.succeed({ id: `thread:${input.key}`, turns: 3 }),
  "threads.get": (input) =>
    input.id === "gone"
      ? Effect.fail(new ThreadNotFound({ id: input.id }))
      : Effect.succeed({ id: input.id, status: "idle" as const, created: DateTime.makeUnsafe(0) }),
  "threads.archive": (input) =>
    input.id === "boom" ? Effect.die("the store is gone") : Effect.void,
  models: () => Effect.succeed(["opus"]),
  "files.tree": (input) => Effect.succeed({ name: input.path, meta: {}, children: [] }),
};

/** Records each call as it ends. */
const recording = (calls: Array<Derive.CallRecord>): Derive.Recorder => ({
  start: () => (entry) => {
    calls.push(entry);
  },
});

const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => assert.fail("expected a rejection"),
    (error: unknown) => error,
  );

describe("a watcher's API derived from an RPC group", () => {
  it("calls by dotted name, checks the input, throws tagged errors, and records every call as data", async () => {
    const calls: Derive.CallRecord[] = [];
    const toy = Derive.api("toy", Toy, handlers, recording(calls));

    const launched = await toy.threads.launch({ key: "build:x", prompt: "Build x." });
    assert.deepStrictEqual(launched, { id: "thread:build:x", turns: 3 });
    assert.deepStrictEqual(await toy.models(), ["opus"]);
    await toy.threads.archive({ id: "t1" });
    await toy.threads.get({ id: "t1" });

    const notFound = await rejection(toy.threads.get({ id: "gone" }));
    assert.instanceOf(notFound, ThreadNotFound);

    // @ts-expect-error a prompt is a string
    const invalid = await rejection(toy.threads.launch({ key: "k", prompt: 3 }));
    assert.instanceOf(invalid, Derive.InvalidInput);

    await rejection(toy.threads.archive({ id: "boom" }));

    // An event source is not a call.
    // @ts-expect-error `changed` is a stream
    assert.isUndefined(toy.changed);

    assert.deepStrictEqual(JSON.parse(JSON.stringify(calls)), calls);
    assert.deepStrictEqual(calls, [
      {
        call: "toy.threads.launch",
        input: { key: "build:x", prompt: "Build x." },
        outcome: "success",
        result: { id: "thread:build:x", turns: "3" },
      },
      { call: "toy.models", input: null, outcome: "success", result: ["opus"] },
      { call: "toy.threads.archive", input: { id: "t1" }, outcome: "success", result: null },
      {
        call: "toy.threads.get",
        input: { id: "t1" },
        outcome: "success",
        result: { id: "t1", status: "idle", created: "1970-01-01T00:00:00.000Z" },
      },
      {
        call: "toy.threads.get",
        input: { id: "gone" },
        outcome: "failure",
        error: { _tag: "ThreadNotFound", id: "gone" },
      },
      {
        call: "toy.threads.launch",
        input: { key: "k", prompt: 3 },
        outcome: "defect",
        message: 'Expected string\n  at ["prompt"]',
      },
      {
        call: "toy.threads.archive",
        input: { id: "boom" },
        outcome: "defect",
        message: "the store is gone",
      },
    ]);
  });

  it("fakes the API with plain answers, recording the calls and acting on nothing", async () => {
    const calls: Derive.CallRecord[] = [];
    const toy = Derive.fake(
      "toy",
      Toy,
      { "threads.launch": (input) => ({ id: `fake:${input.key}`, turns: 0 }) },
      recording(calls),
    );

    assert.deepStrictEqual(await toy.threads.launch({ key: "k", prompt: "p" }), {
      id: "fake:k",
      turns: 0,
    });
    // No answer: a void result is undefined, any other is a loud failure of the test.
    assert.isUndefined(await toy.threads.archive({ id: "t1" }));
    const unanswered = await rejection(toy.threads.get({ id: "t1" }));
    assert.match(String(unanswered), /no answer for toy\.threads\.get/);

    assert.deepStrictEqual(
      calls.map((call) => [call.call, call.outcome]),
      [
        ["toy.threads.launch", "success"],
        ["toy.threads.archive", "success"],
        ["toy.threads.get", "defect"],
      ],
    );
  });

  it("refuses a group whose calls a watcher's API cannot hold", () => {
    const clash = RpcGroup.make(Rpc.make("threads"), Rpc.make("threads.get"));
    assert.throws(
      () => Derive.fake("toy", clash, {}, recording([])),
      /threads is also a namespace/,
    );
    const proto = RpcGroup.make(Rpc.make("__proto__.y"));
    assert.throws(
      () => Derive.fake("toy", proto, {}, recording([])),
      /not a dotted path of identifiers/,
    );
  });

  it("writes the guide's reference from the group", () => {
    assert.strictEqual(
      reference("toy", Toy),
      [
        "## `toy`",
        "### Calls",
        "#### `toy.threads.launch(input)`",
        "Launch a thread, once per key.",
        "Input:\n\n```ts\n{\n  readonly key: string;\n  /** The first message. */\n  readonly prompt: string;\n  readonly tags?: ReadonlyArray<string> | undefined;\n}\n```",
        "Result:\n\n```ts\n{\n  readonly id: string;\n  readonly turns: number;\n}\n```",
        "#### `toy.threads.get(input)`",
        "Input:\n\n```ts\n{\n  readonly id: string;\n}\n```",
        'Result:\n\n```ts\n{\n  readonly id: string;\n  readonly status: "idle" | "running";\n  readonly created: DateTime.Utc;\n}\n```',
        'Errors, thrown:\n\n```ts\nThreadNotFound {\n  readonly _tag: "ThreadNotFound";\n  readonly id: string;\n}\n```',
        "#### `toy.threads.archive(input)`",
        "Input:\n\n```ts\n{\n  readonly id: string;\n}\n```",
        "Result:\n\n```ts\nvoid\n```",
        "#### `toy.models()`",
        "Result:\n\n```ts\nReadonlyArray<string>\n```",
        "#### `toy.files.tree(input)`",
        "Input:\n\n```ts\n{\n  readonly path: string;\n}\n```",
        "Result:\n\n```ts\n{\n  readonly name: string;\n  readonly meta: {\n    readonly [key: string]: string;\n  };\n  readonly children: ReadonlyArray<Entry>;\n}\n```",
        "### Events",
        "#### `on(toy.changed(filter), handler)`",
        "Filter:\n\n```ts\n{\n  readonly under: string;\n}\n```",
        "The event's `data`:\n\n```ts\n{\n  readonly ref: string;\n  readonly paths: ReadonlyArray<string>;\n}\n```",
      ].join("\n\n"),
    );
  });

  it("writes the reference of Pult's own groups, every call and event", () => {
    const text = [reference("pult", PultGroup), reference("monore", MonoreGroup)].join("\n\n");
    for (const heading of [
      "pult.threads.launch(input)",
      "pult.threads.update(input)",
      "pult.models.list()",
      "pult.events.redeliver(input)",
      "on(pult.watchers.failed(filter), handler)",
      "monore.tasks.update(input)",
      "monore.files.read(input)",
    ])
      assert.include(text, `#### \`${heading}\``);
    // A watcher's comment is by its Star, never an author it names.
    assert.include(
      text,
      "Change a task and add a comment to it by the watcher's Star, in one changeset landed on main.",
    );
    assert.notInclude(text, "readonly author: string;\n      readonly text");
  });
});
