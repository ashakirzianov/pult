import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";

import { type ExtensionHost, HostCallError, type Thread } from "../extension.ts";
import { Effect, FileSystem, Layer, launchedThreadId, Path, Schema } from "../host.ts";
import * as Channels from "../channels/channels.ts";
import * as Conversations from "../conversation/conversation.ts";
import type { ReadLimits } from "../limits/usageLimitsTool.ts";
import type { Star } from "../stars/stars.ts";
import { api, type CallRecord } from "./derive/api.ts";
import { NotFound, Refused } from "./package/api.ts";
import { PultGroup } from "./package/pult.ts";
import { tool } from "./package/tool.ts";
import * as PultApi from "./pultApi.ts";
import type { Caller } from "./runtime.ts";
import type { ThreadToolsApi } from "./threadTools.ts";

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
  promptCacheExpiresAt: "2026-12-04T08:05:00.000Z",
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
    name: "pult",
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
  /** Each launch's list as the thread tools were given it, then its thread confirmed; a list naming `nope` is refused. */
  const bound: Array<readonly [string, string, unknown]> = [];
  const threadTools: ThreadToolsApi = {
    bind: (caller, threadId, tools) =>
      tools !== "all" && tools.includes("nope")
        ? Effect.fail("The server has no tool nope.")
        : Effect.sync(() => void bound.push([caller.watcher, threadId, tools])),
    launched: (threadId) => Effect.sync(() => void bound.push(["launched", threadId, null])),
    running: () => Effect.void,
  };
  const channels = yield* Channels.make(
    path.join(directory, "channels"),
    yield* Conversations.make(),
  );
  /** Each timer set, with the folder of the watcher that set it. */
  const timers: Array<readonly [string, unknown]> = [];
  const handlers = yield* PultApi.make(
    fakeHost(calls),
    readLimits,
    threadTools,
    { post: channels.post, username: Effect.succeed("anton") },
    (folder, input) => Effect.sync(() => void timers.push([folder, input])),
  );
  const caller = (watcher: string): Caller => ({
    star,
    watcher,
    tools: new Map(),
    // Each watcher but `deaf` hears its timers.
    sources: new Set(watcher === "deaf" ? [] : ["pult.timers.due"]),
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
  return { calls, bound, channels, redelivered, records, pultOf, timers, directory };
}).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

const MODEL = { instanceId: "codex", model: "gpt-5" };

const reportBack = tool("report_back", {
  description: "Reports back.",
  input: Schema.Struct({ outcome: Schema.String }),
  bound: Schema.Struct({ task: Schema.String }),
});
const note = tool("note", { description: "Notes.", input: Schema.Struct({ line: Schema.String }) });

describe("the pult group's calls", () => {
  it.effect("launch and send under the watcher's own keys, tagged and headed by its Star", () =>
    Effect.gen(function* () {
      const { calls, bound, pultOf } = yield* setup;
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
          tools: ["schedule_task", reportBack.with({ task: "a" }), note],
        }),
      );
      assert.deepStrictEqual(launched, { threadId: "thread-2", resumed: false });
      // Its list is kept under the thread the launch makes, before it runs, and confirmed after.
      const threadId = yield* launchedThreadId("pult", "watcher:star-1/builder:build:a").pipe(
        Effect.provide(NodeCrypto.layer),
      );
      assert.deepStrictEqual(bound, [
        [
          "builder",
          threadId,
          ["schedule_task", { name: "report_back", bound: { task: "a" } }, { name: "note" }],
        ],
        ["launched", threadId, null],
      ]);
      yield* Effect.promise(() =>
        pult.threads.send({ key: "nudge", threadId: "thread-1", message: "Done?" }),
      );
      const [launch, send] = (calls as Array<readonly [string, Record<string, unknown>]>).map(
        ([, input]) => input,
      );
      assert.strictEqual(launch!.key, "watcher:star-1/builder:build:a");
      assert.deepStrictEqual(launch!.tags, ["pult:child:star:star-1", "builds"]);
      assert.strictEqual(launch!.interactionMode, "default");
      // No line of the runtime's: the model reads the message as written, the page draws the caption.
      const header = {
        caption: {
          reply: false,
          lead: "From",
          name: "Omega",
          open: null,
          note: "watcher builder",
        },
      };
      assert.deepStrictEqual(launch!.header, header);
      assert.strictEqual(launch!.message, "Go.");
      assert.strictEqual(send!.key, "watcher:star-1/builder:nudge");
      assert.strictEqual(send!.text, "Done?");
      assert.deepStrictEqual(send!.header, header);
    }).pipe(Effect.scoped),
  );

  it.effect("tells a watcher its own Star", () =>
    Effect.gen(function* () {
      const { pultOf } = yield* setup;
      assert.deepStrictEqual(yield* Effect.promise(() => pultOf("builder").star.get()), {
        id: "star-1",
        name: "Omega",
        folder: "/stars/omega",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("gives a thread as the server keeps it, its prompt cache's expiry included", () =>
    Effect.gen(function* () {
      const { pultOf } = yield* setup;
      assert.deepStrictEqual(
        yield* Effect.promise(() => pultOf("builder").threads.get({ threadId: "thread-1" })),
        THREAD,
      );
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
            tools: "all",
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
            tools: "all",
          })
          .catch((error: unknown) => error),
      );
      assert.instanceOf(badModel, Refused);
      // A list the thread tools refuse launches nothing; a launch must name its tools.
      const launches = calls.length;
      const badList = yield* Effect.promise(() =>
        pult.threads
          .launch({
            key: "k",
            path: "/work/one",
            title: "t",
            modelSelection: MODEL,
            runtimeMode: "full-access",
            tools: ["nope"],
          })
          .catch((error: unknown) => error),
      );
      assert.instanceOf(badList, Refused);
      assert.strictEqual((badList as Refused).message, "The server has no tool nope.");
      const unnamed = yield* Effect.promise(() =>
        pult.threads
          .launch({
            key: "k",
            path: "/work/one",
            title: "t",
            modelSelection: MODEL,
            runtimeMode: "full-access",
          } as never)
          .catch((error: unknown) => error),
      );
      assert.match(String(unnamed), /Missing key[\s\S]*"tools"/);
      assert.strictEqual(calls.length, launches);
      const reserved = yield* Effect.promise(() =>
        pult.threads
          .launch({
            key: "k",
            path: "/work/one",
            title: "t",
            modelSelection: MODEL,
            runtimeMode: "full-access",
            tags: ["pult:channel:main"],
            tools: "all",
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
      const errors = yield* Effect.forEach(
        [
          () => pult.projects.create({ key: "two", title: "Two", workspaceRoot: "/work/three" }),
          () => pult.projects.create({ key: "one", title: "One", workspaceRoot: "/work/one" }),
          // Another watcher's key of the same name is its own.
          () =>
            pultOf("other").projects.create({
              key: "two",
              title: "Two",
              workspaceRoot: "/work/two",
            }),
        ],
        (call) => Effect.promise(() => call().catch((error: unknown) => error)),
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

  it.effect(
    "sets a timer in the watcher's own folder; refuses an instant with no offset, and a watcher deaf to its timers",
    () =>
      Effect.gen(function* () {
        const { pultOf, timers, directory } = yield* setup;
        const pult = pultOf("channel");
        const at = "2026-12-08T09:00:00Z";
        yield* Effect.promise(() => pult.timers.set({ key: "remind:a", at, data: { text: "a" } }));
        const refusal = (set: () => Promise<void>) =>
          Effect.promise(() =>
            set().then(
              () => undefined,
              (error: unknown) => (error as { readonly _tag: string })._tag,
            ),
          );
        assert.strictEqual(
          yield* refusal(() =>
            pult.timers.set({ key: "remind:b", at: "2026-12-08T09:00:00", data: {} }),
          ),
          "InvalidInput",
        );
        assert.strictEqual(
          yield* refusal(() =>
            pult.timers.set({ key: "remind:b", at: "2026-02-30T09:00:00Z", data: {} }),
          ),
          "InvalidInput",
        );
        assert.strictEqual(
          yield* refusal(() => pultOf("deaf").timers.set({ key: "remind:c", at, data: {} })),
          "Refused",
        );
        assert.deepStrictEqual(timers, [
          [`${directory}/star-1/channel`, { key: "remind:a", at, data: { text: "a" } }],
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("posts to a channel as the Star, once per key, creating the channel", () =>
    Effect.gen(function* () {
      const { channels, pultOf } = yield* setup;
      const pult = pultOf("builder");
      const first = yield* Effect.promise(() =>
        pult.channels.post({ key: "built:a", channel: "builds", text: "a: built" }),
      );
      const again = yield* Effect.promise(() =>
        pult.channels.post({ key: "built:a", channel: "builds", text: "a: built, again" }),
      );
      assert.strictEqual(again.file, first.file);
      // For a thread, as an inline tool's reply: the message names it and its environment.
      yield* Effect.promise(() =>
        pult.channels.post({
          key: "reply:e-1",
          channel: "builds",
          text: "Done.",
          thread: { id: "thread-9", environment: "env-2" },
        }),
      );
      const channel = yield* channels.get("builds");
      assert.deepStrictEqual(
        channel?.messages.map(({ author, key, thread, environment }) => ({
          author,
          key,
          thread,
          environment,
        })),
        [
          {
            author: "anton+omega",
            key: "watcher:star-1/builder:built:a",
            thread: null,
            environment: null,
          },
          {
            author: "anton+omega",
            key: "watcher:star-1/builder:reply:e-1",
            thread: "thread-9",
            environment: "env-2",
          },
        ],
      );
      const refusal = (input: Parameters<typeof pult.channels.post>[0]) =>
        Effect.promise(() =>
          pult.channels.post(input).then(
            () => undefined,
            (error: unknown) => (error as Refused).message,
          ),
        );
      assert.strictEqual(
        yield* refusal({ key: "built:a", channel: "other", text: "a: built" }),
        'The key was posted to the channel "builds" already.',
      );
      assert.strictEqual(
        yield* refusal({ key: "built:b", channel: "builds", text: " \n" }),
        "`text` is blank.",
      );
      // A writing thread needs both its ids.
      assert.include(
        yield* refusal({
          key: "reply:e-2",
          channel: "builds",
          text: "Done.",
          thread: { id: "thread-9", environment: "" },
        }),
        'at ["thread"]["environment"]',
      );
      assert.strictEqual(yield* channels.get("other"), undefined);
    }).pipe(Effect.scoped),
  );
});
