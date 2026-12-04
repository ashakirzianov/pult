import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";

import { type ExtensionHost, HostCallError, type Thread } from "../extension.ts";
import { Effect, FileSystem, Path } from "../host.ts";
import type { ReadLimits } from "../limits/usageLimitsTool.ts";
import type { Star } from "../stars/stars.ts";
import { api, type CallRecord } from "./derive/api.ts";
import { NotFound, Refused } from "./package/api.ts";
import { PultGroup } from "./package/pult.ts";
import * as PultApi from "./pultApi.ts";
import type { Caller } from "./runtime.ts";

const THREAD: Thread = {
  id: "thread-1",
  projectId: "project-1",
  worktreePath: null,
  settledAt: null,
  archivedAt: null,
  deletedAt: null,
  title: "One",
  tags: [],
  status: "idle",
  createdAt: "2026-12-04T08:00:00.000Z",
  updatedAt: "2026-12-04T08:00:00.000Z",
};

/** The contract's calls the handlers make, each recorded; a launch of folder `/refused` fails. */
const fakeHost = (calls: Array<readonly [string, unknown]>) => {
  const projects = [{ id: "project-1", workspaceRoot: "/work/one", archivedAt: null }];
  const record =
    <A>(name: string, result: A) =>
    (input?: unknown) =>
      Effect.sync(() => {
        calls.push([name, input]);
        return result;
      });
  return {
    threads: {
      get: (id: string) => Effect.succeed(id === THREAD.id ? THREAD : null),
      launch: (input: { readonly path: string }) =>
        input.path === "/refused"
          ? Effect.fail(new HostCallError({ call: "threads.launch", message: "no such folder" }))
          : record("threads.launch", { threadId: "thread-2", resumed: false })(input),
      send: record("threads.send", undefined),
      list: record("threads.list", [THREAD]),
      read: record("threads.read", []),
      update: record("threads.update", undefined),
      settle: record("threads.settle", undefined),
      archive: record("threads.archive", undefined),
      interrupt: record("threads.interrupt", undefined),
    },
    projects: {
      list: () => Effect.succeed(projects),
      create: (input: { readonly title: string; readonly workspaceRoot: string }) =>
        Effect.sync(() => {
          calls.push(["projects.create", input]);
          const made = {
            id: `project-${projects.length + 1}`,
            workspaceRoot: input.workspaceRoot,
            archivedAt: null,
          };
          projects.push(made);
          return made;
        }),
    },
    models: { list: () => Effect.succeed([]) },
  } as unknown as ExtensionHost;
};

const star: Star = {
  id: "star-1",
  name: "Omega",
  description: "",
  tint: "amber",
  created: "2026-11-01T00:00:00.000Z",
  defaultChannel: "main",
  root: "/stars/omega",
  form: "bundle",
  projectId: ProjectId.make("project-1"),
};

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "pult-api-" });
  const calls: Array<readonly [string, unknown]> = [];
  const redelivered: Array<string> = [];
  const readLimits = (() =>
    Effect.succeed({ now: "2026-12-04T08:00:00.000Z", accounts: [], notices: [] })) as ReadLimits;
  const handlers = yield* PultApi.make(fakeHost(calls), readLimits);
  const caller = (watcher: string): Caller => ({
    star,
    watcher,
    directory: path.join(directory, star.id, watcher),
    redeliver: (failure) =>
      failure === "f-1"
        ? Effect.sync(() => void redelivered.push(failure))
        : Effect.fail(new NotFound({ call: "pult.events.redeliver", message: "none" })),
  });
  const records: Array<CallRecord> = [];
  const recorder = {
    start: () => (entry: CallRecord) => {
      records.push(entry);
    },
  };
  const pultOf = (watcher: string) => api("pult", PultGroup, handlers(caller(watcher)), recorder);
  return { calls, redelivered, records, pultOf };
}).pipe(Effect.provide(NodeServices.layer));

const MODEL = { instanceId: "codex", model: "gpt-5" };

describe("the pult group's calls", () => {
  it.effect("launch and send under the watcher's own keys, tagged and headed by its Star", () =>
    Effect.gen(function* () {
      const { calls, pultOf } = yield* setup;
      const pult = pultOf("builder");
      const launched = yield* Effect.promise(() =>
        pult.threads.launch({
          key: "build:a",
          path: "/work/one",
          title: "Build a",
          message: "Go.",
          modelSelection: MODEL,
          runtimeMode: "full-access",
          tags: ["builds", "builds"],
        }),
      );
      assert.deepStrictEqual(launched, { threadId: "thread-2", resumed: false });
      yield* Effect.promise(() =>
        pult.threads.send({ key: "nudge", threadId: "thread-1", message: "Done?" }),
      );
      const [launch, send] = (calls as Array<readonly [string, Record<string, unknown>]>).map(
        ([, input]) => input,
      );
      assert.strictEqual(launch!.key, "watcher:star-1/builder:build:a");
      assert.deepStrictEqual(launch!.tags, ["pult:child:star:star-1", "builds"]);
      assert.strictEqual(launch!.interactionMode, "default");
      assert.strictEqual(
        (launch!.header as { readonly line: string }).line,
        "From the Star Omega's watcher builder",
      );
      assert.strictEqual(send!.key, "watcher:star-1/builder:nudge");
      assert.strictEqual(send!.text, "Done?");
    }).pipe(Effect.scoped),
  );

  it.effect("throws NotFound for a thread of none, Refused for what the server refuses", () =>
    Effect.gen(function* () {
      const { calls, pultOf } = yield* setup;
      const pult = pultOf("builder");
      const missing = yield* Effect.promise(() =>
        pult.threads
          .update({ threadId: "thread-9", action: "rename", title: "x" })
          .catch((error: unknown) => error),
      );
      assert.instanceOf(missing, NotFound);
      assert.strictEqual((missing as NotFound).call, "pult.threads.update");
      const refused = yield* Effect.promise(() =>
        pult.threads
          .launch({
            key: "k",
            path: "/refused",
            title: "t",
            modelSelection: MODEL,
            runtimeMode: "full-access",
          })
          .catch((error: unknown) => error),
      );
      assert.instanceOf(refused, Refused);
      assert.strictEqual((refused as Refused).message, "no such folder");
      const badModel = yield* Effect.promise(() =>
        pult.threads
          .launch({
            key: "k",
            path: "/work/one",
            title: "t",
            modelSelection: { instanceId: "Not A Slug!", model: "m" },
            runtimeMode: "full-access",
          })
          .catch((error: unknown) => error),
      );
      assert.instanceOf(badModel, Refused);
      const reserved = yield* Effect.promise(() =>
        pult.threads
          .launch({
            key: "k",
            path: "/work/one",
            title: "t",
            modelSelection: MODEL,
            runtimeMode: "full-access",
            tags: ["pult:channel:main"],
          })
          .catch((error: unknown) => error),
      );
      assert.instanceOf(reserved, Refused);
      yield* Effect.promise(() =>
        pult.threads.update({ threadId: "thread-1", action: "tag", tag: "seen", tagged: true }),
      );
      assert.deepStrictEqual(calls, [
        ["threads.update", { threadId: "thread-1", tag: "seen", tagged: true }],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("creates a project once per key, and refuses a folder that has one", () =>
    Effect.gen(function* () {
      const { calls, pultOf } = yield* setup;
      const pult = pultOf("builder");
      const made = yield* Effect.promise(() =>
        pult.projects.create({ key: "two", title: "Two", workspaceRoot: "/work/two" }),
      );
      // The same key again, as a retried handler makes it: the same project.
      const again = yield* Effect.promise(() =>
        pult.projects.create({ key: "two", title: "Two", workspaceRoot: "/work/two/" }),
      );
      assert.deepStrictEqual(again, made);
      assert.strictEqual(calls.length, 1);
      const errors = yield* Effect.promise(() =>
        Promise.all(
          [
            pult.projects.create({ key: "two", title: "Two", workspaceRoot: "/work/three" }),
            pult.projects.create({ key: "one", title: "One", workspaceRoot: "/work/one" }),
            // Another watcher's key of the same name is its own.
            pultOf("other").projects.create({
              key: "two",
              title: "Two",
              workspaceRoot: "/work/two",
            }),
          ].map((call) => call.catch((error: unknown) => error)),
        ),
      );
      assert.deepStrictEqual(
        errors.map((error) => (error as Refused)._tag),
        ["Refused", "Refused", "Refused"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("redelivers through the runtime, and records each call", () =>
    Effect.gen(function* () {
      const { redelivered, records, pultOf } = yield* setup;
      const pult = pultOf("builder");
      yield* Effect.promise(() => pult.events.redeliver({ failure: "f-1" }));
      const missing = yield* Effect.promise(() =>
        pult.events.redeliver({ failure: "f-2" }).catch((error: unknown) => error),
      );
      assert.instanceOf(missing, NotFound);
      assert.deepStrictEqual(redelivered, ["f-1"]);
      assert.deepStrictEqual(
        records.map((entry) => [entry.call, entry.outcome]),
        [
          ["pult.events.redeliver", "success"],
          ["pult.events.redeliver", "failure"],
        ],
      );
    }).pipe(Effect.scoped),
  );
});
