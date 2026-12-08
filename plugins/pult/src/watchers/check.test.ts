import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";

import { Effect, FileSystem, Layer, Path, ProcessRunner } from "../host.ts";
import { check } from "./check.ts";
import * as Toolchain from "./toolchain.ts";

const layer = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));

const MAIN = `import { on, pult, watcher } from "@pult/watcher";
import { label } from "./label.ts";

export default watcher([
  on(pult.threads.settled({}), async (event, { state }) => {
    await state.set(event.subject, label(event.subject));
  }),
]);
`;

const LABEL = `export const label = (id: string): string => \`settled \${id}\`;
`;

const TESTS = `import { deliver, fake, pult, test } from "@pult/watcher";
import main from "./main.ts";

test("stores a settled thread's label", async () => {
  const context = fake();
  await deliver(main, pult.threads.settled({}), { threadId: "t1" }, context, { subject: "t1" });
  if (context.stored.t1 !== "settled t1") throw new Error(\`stored \${String(context.stored.t1)}\`);
});

test("leaves a call unawaited", async () => {
  const context = fake();
  void context.pult.threads.get({ threadId: "t1" });
});

test("expects the wrong label", async () => {
  const context = fake();
  await deliver(main, pult.threads.settled({}), { threadId: "t1" }, context, { subject: "t1" });
  if (context.stored.t1 !== "done t1") throw new Error("not the label it wanted");
});
`;

/** A folder of `files` in the test's own temporary folder, `../lib/` beside it as a Star's. */
const folderOf = (files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "pult-watcher-check-test-" });
    const folder = path.join(root, "probe.watcher");
    for (const [file, text] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(folder, file)), { recursive: true });
      yield* fs.writeFileString(path.join(folder, file), text);
    }
    return folder;
  });

describe("pult_watcher_check's check", () => {
  it.live(
    "runs the watcher's tests once it typechecks, naming the one that fails with its frames",
    () =>
      Effect.gen(function* () {
        const folder = yield* folderOf({
          "main.ts": MAIN,
          "label.ts": LABEL,
          "tests/main.test.ts": TESTS.replace('"./main.ts"', '"../main.ts"'),
        });
        const checked = yield* check(folder);
        assert.deepStrictEqual(checked.typecheck, { passed: true, diagnostics: "" });
        assert.strictEqual(checked.stopped, null);
        assert.deepStrictEqual(
          checked.tests?.map(({ file, name, passed }) => ({ file, name, passed })),
          [
            { file: "tests/main.test.ts", name: "stores a settled thread's label", passed: true },
            { file: "tests/main.test.ts", name: "leaves a call unawaited", passed: false },
            { file: "tests/main.test.ts", name: "expects the wrong label", passed: false },
          ],
        );
        // A call the fake has no answer for, rejected after its test returned, fails that test.
        assert.match(
          checked.tests?.[1]?.error ?? "",
          /^Error: A promise it did not await was rejected: /,
        );
        const error = checked.tests?.[2]?.error ?? "";
        // Its frames are the watcher's own files, by their paths in the folder.
        assert.match(
          error,
          /^Error: not the label it wanted\n {4}at (async )?tests\/main\.test\.ts:\d+:\d+/,
        );
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("passes the guide's worked example, its typecheck and each of its tests", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { guide } = yield* Toolchain.locate();
      const checked = yield* check(path.join(guide, "report-back.watcher"));
      assert.deepStrictEqual(checked.typecheck, { passed: true, diagnostics: "" });
      assert.strictEqual(checked.stopped, null);
      assert.deepStrictEqual(
        checked.tests?.map(({ file, name, passed, error }) => ({ file, name, passed, error })),
        [
          {
            file: "main.test.ts",
            name: "at nine it launches one thread with report_back alone",
            passed: true,
            error: null,
          },
          {
            file: "main.test.ts",
            name: "a report is kept under its day, and answered",
            passed: true,
            error: null,
          },
        ],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.live("passes each watcher of the template Star, its typecheck, its own tests and lib/'s", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const template = yield* path.fromFileUrl(new URL("generic.star", import.meta.url));
      const watchers = (yield* fs.readDirectory(template))
        .filter((name) => name.endsWith(".watcher"))
        .sort();
      const results = [];
      for (const name of watchers) {
        const checked = yield* check(path.join(template, name));
        const tests = checked.tests ?? [];
        results.push({
          watcher: name,
          typecheck: checked.typecheck,
          stopped: checked.stopped,
          failing: tests.filter((each) => !each.passed),
          own: tests.some((each) => !each.file.startsWith("../lib/")),
          lib: tests.some((each) => each.file.startsWith("../lib/")),
        });
      }
      assert.include(watchers, "failures.watcher");
      assert.deepStrictEqual(
        results,
        watchers.map((watcher) => ({
          watcher,
          typecheck: { passed: true, diagnostics: "" },
          stopped: null,
          failing: [],
          own: true,
          lib: true,
        })),
      );
      // An inline tool's name is one for the whole server: a second, different `post` would have
      // every launch of its watcher refused.
      const posts = new Map<string, string>();
      for (const name of watchers) {
        const main = yield* fs.readFileString(path.join(template, name, "main.ts"));
        const declared = /^export const post = tool\("post", \{\n[\s\S]*?\n\}\);$/mu.exec(main);
        if (declared !== null) posts.set(name, declared[0]);
      }
      assert.deepStrictEqual([...posts.keys()], ["channel.watcher", "reflection.watcher"]);
      assert.strictEqual(posts.get("channel.watcher"), posts.get("reflection.watcher"));
    }).pipe(Effect.provide(layer)),
  );

  it.live(
    "checks a watcher with the lib/ beside it as a version holds it, running lib/'s tests after the watcher's",
    () =>
      Effect.gen(function* () {
        const folder = yield* folderOf({
          "main.ts": MAIN.replace('"./label.ts"', '"../lib/label.ts"'),
          "main.test.ts": TESTS.split('\ntest("leaves')[0]!,
          "../lib/label.ts": LABEL,
          "../lib/label.test.ts": `import { test } from "@pult/watcher";
import { label } from "./label.ts";

test("labels", () => {
  if (label("x") !== "settled x") throw new Error(label("x"));
});
test("fails in lib", () => {
  throw new Error("from lib");
});
`,
        });
        const checked = yield* check(folder);
        assert.deepStrictEqual(checked.typecheck, { passed: true, diagnostics: "" });
        assert.deepStrictEqual(
          checked.tests?.map(({ file, name, passed }) => ({ file, name, passed })),
          [
            { file: "main.test.ts", name: "stores a settled thread's label", passed: true },
            { file: "../lib/label.test.ts", name: "labels", passed: true },
            { file: "../lib/label.test.ts", name: "fails in lib", passed: false },
          ],
        );
        assert.match(
          checked.tests?.[2]?.error ?? "",
          /^Error: from lib\n {4}at .*\.\.\/lib\/label\.test\.ts:\d+:\d+/,
        );
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("calls an inline tool as the runtime does: its data checked, its return an object", () =>
    Effect.gen(function* () {
      const folder = yield* folderOf({
        "main.ts": `import { on, Schema, tool, watcher } from "@pult/watcher";
export const echo = tool("echo", { description: "Echo.", input: Schema.Struct({ word: Schema.String }) });
export default watcher([on(echo, (event) => (event.data.word === "list" ? ([] as never) : { said: event.data.word }))]);
`,
        "main.test.ts": `import { deliver, fake, test } from "@pult/watcher";
import main, { echo } from "./main.ts";

test("answers", async () => {
  const said = await deliver(main, echo, { word: "hi" }, fake());
  if (said.said !== "hi") throw new Error(JSON.stringify(said));
});
test("misshapen data", () => deliver(main, echo, { word: 1 } as never, fake()).then(() => undefined));
test("no object", () => deliver(main, echo, { word: "list" }, fake()).then(() => undefined));
`,
      });
      const checked = yield* check(folder);
      assert.deepStrictEqual(
        checked.tests?.map(({ passed }) => passed),
        [true, false, false],
      );
      assert.match(
        checked.tests?.[1]?.error ?? "",
        /^SchemaError: Expected string\n  at \["word"\]/,
      );
      assert.match(
        checked.tests?.[2]?.error ?? "",
        /^Error: Its return is no JSON object, which a tool's result must be\./,
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("reports a type error in a test file by its file and line, and runs no test", () =>
    Effect.gen(function* () {
      const folder = yield* folderOf({
        "main.ts": MAIN,
        "label.ts": LABEL,
        "main.test.ts": `${TESTS}\nconst wrong: number = "one";\n`,
      });
      const checked = yield* check(folder);
      assert.strictEqual(checked.typecheck?.passed, false);
      assert.match(checked.typecheck?.diagnostics ?? "", /main\.test\.ts\(\d+,\d+\): error TS2322/);
      assert.strictEqual(checked.tests, null);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("reports a test file whose import throws, by its file", () =>
    Effect.gen(function* () {
      const folder = yield* folderOf({
        "main.ts": MAIN,
        "label.ts": LABEL,
        "main.test.ts": `throw new Error("not even loaded");\n`,
      });
      const checked = yield* check(folder);
      assert.deepStrictEqual(
        checked.tests?.map(({ file, name, passed }) => ({ file, name, passed })),
        [{ file: "main.test.ts", name: null, passed: false }],
      );
      assert.match(checked.tests?.[0]?.error ?? "", /^Error: not even loaded/);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("refuses a folder with no main.ts", () =>
    Effect.gen(function* () {
      const folder = yield* folderOf({ "label.ts": LABEL });
      const empty = yield* Effect.flip(check(folder));
      assert.deepStrictEqual(
        [empty._tag, empty.message],
        ["CheckRefused", `${folder} holds no main.ts.`],
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
