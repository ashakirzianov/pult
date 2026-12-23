// oxlint-disable effecttsgo/node-builtin-import -- the fixture seeds a real monore server as a person would.
// oxlint-disable effecttsgo/process-env-in-effect -- the CLI reads its token from the server's environment, which a test swaps.
// The monore group's calls over a real `monore` against `scm-server serve`. Skipped, with the reason
// printed, unless MONORE_TEST_BIN and MONORE_TEST_SERVER_BIN name the two binaries.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";

import { Digest, Effect, Layer, ServerConfig, ServerSettings, VcsProcess } from "../host.ts";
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
      NodeFS.mkdirSync(NodePath.join(seed, "tasks", `${name}.task`), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(seed, "tasks", `${name}.task`, "bundle.md"),
        head(properties, body),
      );
    };
    task(
      "a",
      { title: "Task A", priority: "low", status: "open", "tag-list": ["x"] },
      "A's body.\n",
    );
    // Its title under the old name alone, as `e`'s; `c` holds both names.
    task("b", { "monore-title": "Task B", priority: "urgent", status: "open" }, "B.\n");
    task(
      "c",
      { "monore-title": "Old C", priority: "high", status: "done", title: "Task C" },
      "C.\n",
    );
    // Edited by hand: a `title` that is no string, and a line that is not `key: <JSON>`.
    NodeFS.mkdirSync(NodePath.join(seed, "tasks", "d.task"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(seed, "tasks", "d.task", "bundle.md"),
      '---\nmonore-title: "Old D"\ntitle: 4\nnotes: written by hand\n---\n\nD.\n',
    );
    const comments = NodePath.join(seed, "tasks", "a.task", "comments.conversation");
    NodeFS.mkdirSync(comments);
    // Its `bundle.md` sorts after every comment, and is none.
    NodeFS.writeFileSync(NodePath.join(comments, "bundle.md"), "");
    NodeFS.writeFileSync(NodePath.join(comments, "2026-12-01T000000Z-bob.md"), "First.\n");
    NodeFS.writeFileSync(NodePath.join(comments, "2026-12-02T000000Z-ann.md"), "Second.\n");
    // From before conversations: its comments are under `comments/`.
    task("e", { "monore-title": "Task E", status: "done" }, "E.\n");
    NodeFS.mkdirSync(NodePath.join(seed, "tasks", "e.task", "comments"));
    NodeFS.writeFileSync(
      NodePath.join(seed, "tasks", "e.task", "comments", "2026-12-01T000000Z-bob.md"),
      "Old.\n",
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
    Digest.layerWebCrypto,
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
          sources: new Set(),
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
              path: "/acme/proj/tasks/a.task/comments.conversation/2026-12-02T000000Z-ann.md",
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
        // Its comments under `comments/`, from before conversations.
        const unmigrated = yield* Effect.promise(() =>
          monore.tasks
            .get({ id: "/acme/proj/tasks/e.task", comments: 1 })
            .catch((error: unknown) => error),
        );
        assert.instanceOf(unmigrated, Refused);
        assert.strictEqual(
          (unmigrated as Refused).message,
          "The task /acme/proj/tasks/e.task keeps comments under comments/, from before conversations: move each file to comments.conversation/ and write an empty bundle.md there.",
        );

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
        // The title by either name, `title` winning, and neither among the properties.
        const titled = yield* Effect.promise(() =>
          monore.tasks.list({ under: "/acme/proj/tasks", closed: true }),
        );
        assert.deepStrictEqual(
          titled.map((row) => [row.title, row.properties]),
          [
            ["Task B", { priority: "urgent", status: "open" }],
            ["Task C", { priority: "high", status: "done" }],
            ["Task A", { priority: "low", status: "open", "tag-list": ["x"] }],
            ["", {}],
            ["Task E", { status: "done" }],
          ],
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
        /^\/acme\/proj\/tasks\/b\.task\/comments\.conversation\/\d{4}-\d{2}-\d{2}T\d{6}Z-ann\+omega\.md$/,
      );
      const landed = yield* Effect.promise(() =>
        monore.files.read({ path: "/acme/proj/tasks/b.task" }),
      );
      assert.include(landed.text, '\ntitle: "Task B, done"\n');
      assert.notInclude(landed.text, "monore-title");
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
      // The first comment made the conversation, its `bundle.md` empty.
      const conversationHead = yield* Effect.promise(() =>
        monore.files.read({ path: "/acme/proj/tasks/b.task/comments.conversation/bundle.md" }),
      );
      assert.strictEqual(conversationHead.text, "");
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
      // An update that gives no title moves the old name's to `title`.
      const moved = yield* Effect.promise(() =>
        monore.tasks.update({ id: "/acme/proj/tasks/e.task", properties: { priority: "low" } }),
      );
      assert.strictEqual(moved.title, "Task E");
      const movedHead = yield* Effect.promise(() =>
        monore.files.read({ path: "/acme/proj/tasks/e.task" }),
      );
      assert.strictEqual(
        movedHead.text,
        '---\npriority: "low"\nstatus: "done"\ntitle: "Task E"\n---\n\nE.\n',
      );
      // A Star whose name an author cannot spell.
      const slashed = yield* monoreOf("closer", { ...star, name: "A/B" });
      const refused = yield* Effect.forEach(
        [
          () => monore.tasks.update({ id: "/acme/proj/tasks/b.task", properties: { title: "x" } }),
          () =>
            monore.tasks.update({
              id: "/acme/proj/tasks/b.task",
              properties: { "monore-title": "x" },
            }),
          () =>
            monore.tasks.update({ id: "/acme/proj/tasks/d.task", properties: { status: "done" } }),
          () =>
            slashed.tasks.update({
              id: "/acme/proj/tasks/b.task",
              comment: { key: "slash", text: "x" },
            }),
          () =>
            monore.tasks.update({
              id: "/acme/proj/tasks/e.task",
              comment: { key: "old", text: "x" },
            }),
        ],
        (call) => Effect.promise(() => call().catch((error: unknown) => error)),
      );
      assert.deepStrictEqual(
        refused.map((error) => (error as Refused)._tag),
        ["Refused", "Refused", "Refused", "Refused", "Refused"],
      );
      for (const spelling of refused.slice(0, 2))
        assert.include((spelling as Refused).message, "set by the call's `title`");
      assert.include((refused[4] as Refused).message, "keeps comments under comments/");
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

  /** A call's failure, as the handler would catch it. */
  const failure = (call: Promise<unknown>) =>
    call.then(() => undefined).catch((error: unknown) => error);

  it.effect(
    "makes a checkout of a prefix at main's tip once per key, and removes it once clean",
    () =>
      Effect.gen(function* () {
        const monore = yield* monoreOf("builder");
        const first = yield* Effect.promise(() =>
          monore.checkouts.create({ key: "build:a", prefix: "/acme/proj/" }),
        );
        assert.isTrue(first.created);
        assert.match(first.path, /\/worktrees\/proj\/watcher-[0-9a-f]{16}$/);
        const status = JSON.parse(harness.monore(first.path, "status", "--json")) as {
          readonly prefix: string;
          readonly base: string;
        };
        const tip = (
          JSON.parse(
            harness.monore(
              harness.scratch,
              "--server",
              harness.address,
              "log",
              "-n",
              "1",
              "--json",
            ),
          ) as { readonly changesets: ReadonlyArray<{ readonly hash: string }> }
        ).changesets[0]!.hash;
        assert.deepStrictEqual([status.prefix, status.base], ["/acme/proj", tip]);
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(first.path, "notes.md"), "utf8"),
          "Notes.\n",
        );

        // Asked again, it answers the same checkout and moves nothing in it.
        NodeFS.writeFileSync(NodePath.join(first.path, "draft.md"), "Mine.\n");
        const again = yield* Effect.promise(() =>
          monore.checkouts.create({ key: "build:a", prefix: "/acme/proj" }),
        );
        assert.deepStrictEqual(again, { path: first.path, created: false });
        assert.isTrue(NodeFS.existsSync(NodePath.join(first.path, "draft.md")));

        // Refused while it holds an edit, then a commit not landed, then a conflict.
        const remove = () => failure(monore.checkouts.remove({ key: "build:a" }));
        const edited = yield* Effect.promise(remove);
        assert.instanceOf(edited, Refused);
        assert.include((edited as Refused).message, "holds 1 uncommitted change;");
        harness.monore(first.path, "commit", "-m", "draft");
        const stacked = yield* Effect.promise(remove);
        assert.include((stacked as Refused).message, "holds 1 commit not landed;");
        harness.monore(seed, "goto");
        NodeFS.writeFileSync(NodePath.join(seed, "draft.md"), "Theirs.\n");
        harness.monore(seed, "commit", "-m", "their draft");
        harness.monore(seed, "land");
        assert.throws(() => harness.monore(first.path, "land"));
        const conflicted = yield* Effect.promise(remove);
        assert.include((conflicted as Refused).message, "holds a conflict;");
        assert.isTrue(NodeFS.existsSync(first.path));

        // A clean one goes, and a key with none answers so.
        const clean = yield* Effect.promise(() =>
          monore.checkouts.create({ key: "build:b", prefix: "/acme/proj" }),
        );
        assert.deepStrictEqual(
          yield* Effect.promise(() => monore.checkouts.remove({ key: "build:b" })),
          { removed: true },
        );
        assert.isFalse(NodeFS.existsSync(clean.path));
        assert.deepStrictEqual(
          yield* Effect.promise(() => monore.checkouts.remove({ key: "build:b" })),
          { removed: false },
        );
      }),
  );

  it.effect(
    "refuses the whole tree, a prefix main lacks, and a key's folder that is not its checkout",
    () =>
      Effect.gen(function* () {
        const monore = yield* monoreOf("builder");
        const whole = yield* Effect.promise(() =>
          failure(monore.checkouts.create({ key: "k", prefix: "/" })),
        );
        assert.instanceOf(whole, Refused);
        const missing = yield* Effect.promise(() =>
          failure(monore.checkouts.create({ key: "k", prefix: "/acme/none" })),
        );
        assert.instanceOf(missing, NotFound);

        const made = yield* Effect.promise(() =>
          monore.checkouts.create({ key: "k", prefix: "/acme/proj" }),
        );
        const worktrees = NodePath.dirname(NodePath.dirname(made.path));
        // The checkout of nothing went.
        assert.isFalse(
          NodeFS.existsSync(NodePath.join(worktrees, "none", NodePath.basename(made.path))),
        );
        // A file beside the prefixes' folders, as Finder leaves one, holds no checkout.
        NodeFS.writeFileSync(NodePath.join(worktrees, ".DS_Store"), "");
        // The same key for another prefix.
        const other = yield* Effect.promise(() =>
          failure(monore.checkouts.create({ key: "k", prefix: "/acme/proj/tasks" })),
        );
        assert.include((other as Refused).message, "is not a checkout of /acme/proj/tasks");
        // A folder in its place that is no checkout.
        yield* Effect.promise(() => monore.checkouts.remove({ key: "k" }));
        NodeFS.mkdirSync(made.path);
        NodeFS.writeFileSync(NodePath.join(made.path, "notes.md"), "By hand.\n");
        const create = yield* Effect.promise(() =>
          failure(monore.checkouts.create({ key: "k", prefix: "/acme/proj" })),
        );
        assert.include((create as Refused).message, "is not a checkout of /acme/proj");
        const remove = yield* Effect.promise(() => failure(monore.checkouts.remove({ key: "k" })));
        assert.include((remove as Refused).message, "is not a monore checkout");
        assert.isTrue(NodeFS.existsSync(NodePath.join(made.path, "notes.md")));
      }),
  );
});
