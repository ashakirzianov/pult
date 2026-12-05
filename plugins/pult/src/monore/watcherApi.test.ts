// @effect-diagnostics nodeBuiltinImport:off - the fixture seeds a real monore server as a person would.
// @effect-diagnostics processEnvInEffect:off - the CLI reads its token from the server's environment, which a test swaps.
// The monore group's calls over a real `monore` against `scm-server serve`. Skipped, with the reason
// printed, unless MONORE_TEST_BIN and MONORE_TEST_SERVER_BIN name the two binaries.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";

import { Effect, Layer, ServerConfig, ServerSettings, VcsProcess } from "../host.ts";
import type { Star } from "../stars/stars.ts";
import { api, type CallRecord } from "../watchers/derive/api.ts";
import { NotFound, Refused } from "../watchers/package/api.ts";
import { MonoreGroup } from "../watchers/package/monore.ts";
import {
  MONORE,
  type MonoreTestServer,
  skipped,
  startMonoreTestServer,
  suiteName,
} from "./driver.testkit.ts";
import * as WatcherApi from "./watcherApi.ts";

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

const head = (properties: Record<string, unknown>, body: string) =>
  `---\n${Object.entries(properties)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join("\n")}\n---\n\n${body}`;

describe.skipIf(skipped)(suiteName("the monore group's calls"), () => {
  let harness: MonoreTestServer;
  let seed = "";
  /** A key acting as the person `ann`, as a login's agent key does. */
  let annToken = "";

  beforeAll(async () => {
    harness = await startMonoreTestServer();
    harness.monore(harness.scratch, "--server", harness.address, "checkout", "/acme/proj", "seed");
    seed = NodePath.join(harness.scratch, "seed");
    const task = (name: string, properties: Record<string, unknown>, body: string) => {
      NodeFS.mkdirSync(NodePath.join(seed, "tasks", `${name}.task`, "comments"), {
        recursive: true,
      });
      NodeFS.writeFileSync(
        NodePath.join(seed, "tasks", `${name}.task`, "bundle.md"),
        head(properties, body),
      );
    };
    task(
      "a",
      { "monore-title": "Task A", priority: "low", status: "open", "tag-list": ["x"] },
      "A's body.\n",
    );
    task("b", { "monore-title": "Task B", priority: "urgent", status: "open" }, "B.\n");
    task("c", { "monore-title": "Task C", priority: "high", status: "done" }, "C.\n");
    // Edited by hand: a line that is not `key: <JSON>`.
    NodeFS.mkdirSync(NodePath.join(seed, "tasks", "d.task"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(seed, "tasks", "d.task", "bundle.md"),
      '---\nmonore-title: "Task D"\nnotes: written by hand\n---\n\nD.\n',
    );
    NodeFS.writeFileSync(
      NodePath.join(seed, "tasks", "a.task", "comments", "2026-12-01T000000Z-bob.md"),
      "First.\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(seed, "tasks", "a.task", "comments", "2026-12-02T000000Z-ann.md"),
      "Second.\n",
    );
    NodeFS.writeFileSync(NodePath.join(seed, "notes.md"), "Notes.\n");
    harness.monore(seed, "commit", "-m", "seed");
    harness.monore(seed, "land");
    annToken = harness
      .monore(
        harness.scratch,
        "--server",
        harness.address,
        "key",
        "mint",
        "ann",
        "--read",
        "/",
        "--write",
        "/",
        "--ref",
        "*:/",
        "--author",
        "Toolbox </ann/.monore/agents/toolbox>",
      )
      .trim();
  });

  afterAll(() => harness?.stop());

  const layer = Layer.mergeAll(
    VcsProcess.layer,
    ServerSettings.layerTest({ monoreBinaryPath: MONORE! }),
  ).pipe(
    Layer.provideMerge(
      Layer.suspend(() => ServerConfig.layerTest(harness.scratch, { prefix: "t3-watcher-api-" })),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

  const monoreOf = (watcher: string, of: Star = star) =>
    Effect.gen(function* () {
      const handlers = yield* WatcherApi.make(harness.address);
      const records: Array<CallRecord> = [];
      const monore = api(
        "monore",
        MonoreGroup,
        handlers({
          star: of,
          watcher,
          tools: new Map(),
          directory: NodePath.join(harness.scratch, "watcher"),
          redeliver: () => Effect.void,
        }),
        { start: () => (entry) => void records.push(entry) },
      );
      return monore;
    }).pipe(Effect.provide(layer));

  it.effect(
    "reads a task with its newest comments, lists by priority and filter, and reads files",
    () =>
      Effect.gen(function* () {
        const monore = yield* monoreOf("reader");
        const task = yield* Effect.promise(() =>
          monore.tasks.get({ id: "/acme/proj/tasks/a.task", comments: 1 }),
        );
        assert.deepStrictEqual(task, {
          id: "/acme/proj/tasks/a.task",
          title: "Task A",
          description: "A's body.\n",
          properties: { priority: "low", status: "open", "tag-list": ["x"] },
          comments: [
            {
              path: "/acme/proj/tasks/a.task/comments/2026-12-02T000000Z-ann.md",
              time: "2026-12-02T00:00:00Z",
              author: "ann",
              text: "Second.\n",
            },
          ],
        });
        const missing = yield* Effect.promise(() =>
          monore.tasks.get({ id: "/acme/proj/tasks/none.task" }).catch((error: unknown) => error),
        );
        assert.instanceOf(missing, NotFound);

        const open = yield* Effect.promise(() => monore.tasks.list({ under: "/acme/proj/tasks/" }));
        assert.deepStrictEqual(
          open.map((row) => row.id),
          ["/acme/proj/tasks/b.task", "/acme/proj/tasks/a.task", "/acme/proj/tasks/d.task"],
        );
        const all = yield* Effect.promise(() =>
          monore.tasks.list({ under: "/acme/proj", closed: true, where: { "tag-list": "x" } }),
        );
        assert.deepStrictEqual(
          all.map((row) => row.title),
          ["Task A"],
        );

        const notes = yield* Effect.promise(() =>
          monore.files.read({ path: "/acme/proj/notes.md" }),
        );
        assert.deepStrictEqual(notes, { path: "/acme/proj/notes.md", text: "Notes.\n" });
        const bundle = yield* Effect.promise(() =>
          monore.files.read({ path: "/acme/proj/tasks/b.task" }),
        );
        assert.strictEqual(bundle.path, "/acme/proj/tasks/b.task/bundle.md");
        const none = yield* Effect.promise(() =>
          monore.files.read({ path: "/acme/proj/none.md" }).catch((error: unknown) => error),
        );
        assert.instanceOf(none, NotFound);
      }),
  );

  /** Runs `effect` with the CLI acting as `ann`, as the machine's login would. */
  const asAnn = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const saved = process.env.MONORE_TOKEN;
        process.env.MONORE_TOKEN = annToken;
        return saved;
      }),
      () => effect,
      (saved) =>
        Effect.sync(() => {
          process.env.MONORE_TOKEN = saved;
        }),
    );

  it.effect("updates a task and comments once per key by its Star, landed on main", () =>
    Effect.gen(function* () {
      const monore = yield* monoreOf("closer");
      const update = {
        id: "/acme/proj/tasks/b.task",
        title: "Task B, done",
        properties: { status: "done", priority: null },
        // An author given is not the call's to give: it is dropped, and the Star's written.
        comment: { key: "close:b", author: "mallory", text: "Closed by a watcher." },
      };
      const first = yield* Effect.promise(() => monore.tasks.update(update));
      assert.strictEqual(first.title, "Task B, done");
      assert.strictEqual(first.properties.status, "done");
      assert.notProperty(first.properties, "priority");
      assert.match(String(first.properties["closed-date"]), /^\d{4}-\d{2}-\d{2}$/);
      assert.match(
        first.comment!,
        /^\/acme\/proj\/tasks\/b\.task\/comments\/\d{4}-\d{2}-\d{2}T\d{6}Z-ann\+omega\.md$/,
      );
      // Run again, as a retried handler runs it: nothing new is written.
      const again = yield* Effect.promise(() => monore.tasks.update(update));
      assert.strictEqual(again.comment, first.comment);
      const read = yield* Effect.promise(() =>
        monore.tasks.get({ id: "/acme/proj/tasks/b.task", comments: 5 }),
      );
      assert.deepStrictEqual(
        read.comments.map((comment) => [comment.author, comment.text]),
        [["ann+omega", "Closed by a watcher.\n"]],
      );
      const log = JSON.parse(
        harness.monore(harness.scratch, "--server", harness.address, "log", "-n", "5", "--json"),
      ) as { readonly changesets: ReadonlyArray<{ readonly message: string }> };
      assert.deepStrictEqual(
        log.changesets.filter((each) => each.message.includes("updates")).length,
        1,
      );

      // Reopened, its closed date goes.
      const reopened = yield* Effect.promise(() =>
        monore.tasks.update({ id: "/acme/proj/tasks/b.task", properties: { status: "open" } }),
      );
      assert.notProperty(reopened.properties, "closed-date");
      // A Star whose name an author cannot spell.
      const slashed = yield* monoreOf("closer", { ...star, name: "A/B" });
      const refused = yield* Effect.promise(() =>
        Promise.all(
          [
            monore.tasks.update({
              id: "/acme/proj/tasks/b.task",
              properties: { "monore-title": "x" },
            }),
            monore.tasks.update({ id: "/acme/proj/tasks/d.task", properties: { status: "done" } }),
            slashed.tasks.update({
              id: "/acme/proj/tasks/b.task",
              comment: { key: "slash", text: "x" },
            }),
          ].map((call) => call.catch((error: unknown) => error)),
        ),
      );
      assert.deepStrictEqual(
        refused.map((error) => (error as Refused)._tag),
        ["Refused", "Refused", "Refused"],
      );
    }).pipe(asAnn),
  );

  it.effect("refuses a comment where the login does not say whom it acts as", () =>
    Effect.gen(function* () {
      // The server's root key carries no author.
      const monore = yield* monoreOf("closer");
      const refused = yield* Effect.promise(() =>
        monore.tasks
          .update({ id: "/acme/proj/tasks/a.task", comment: { key: "k", text: "x" } })
          .catch((error: unknown) => error),
      );
      assert.instanceOf(refused, Refused);
      assert.include((refused as Refused).message, "whom it acts as");
    }),
  );
});
