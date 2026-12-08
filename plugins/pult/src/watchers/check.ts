/**
 * `pult_watcher_check` (design §5): a folder's watcher, with the `lib/` beside it as its Star's, copied
 * as the runtime lays out a version and checked by a child (`./checkChild.ts`): the load's typecheck,
 * then the watcher's tests and `lib/`'s. It loads no version, touches no running watcher, gates nothing.
 */
import { Effect, FileSystem, HostProcess, Path, ProcessRunner, Schema } from "../host.ts";
import * as Toolchain from "./toolchain.ts";
import { copyVersion, filesOf, LIB, layoutOf, libOf } from "./versions.ts";

/** How long the child may run, every test included. */
const CHILD_DEADLINE_MS = 5 * 60_000;
const OUTPUT_BYTES = 65_536;

export class CheckRefused extends Schema.TaggedError<CheckRefused>()("CheckRefused", {
  message: Schema.String,
}) {}

const TestResult = Schema.Struct({
  file: Schema.String.annotate({
    description: "The test's file, relative to the folder: `lib/`'s as `../lib/<file>`.",
  }),
  name: Schema.NullOr(Schema.String).annotate({
    description: "The test's name; null where its file's import threw.",
  }),
  passed: Schema.Boolean,
  error: Schema.NullOr(Schema.String).annotate({
    description:
      "What it threw, with the frames of the stack in the watcher's own files and `lib/`'s; null where it passed.",
  }),
});

/** What the child writes (`./checkChild.ts`, `ChildResult`). */
const ChildResult = Schema.fromJsonString(
  Schema.Struct({ diagnostics: Schema.String, tests: Schema.NullOr(Schema.Array(TestResult)) }),
);
const decodeChildResult = Schema.decodeUnknownEffect(ChildResult);

export const Checked = Schema.Struct({
  folder: Schema.String,
  typecheck: Schema.NullOr(
    Schema.Struct({
      passed: Schema.Boolean,
      diagnostics: Schema.String.annotate({
        description: "The compiler's, paths relative to the folder; empty when it passes.",
      }),
    }),
  ).annotate({ description: "Null where the check stopped before it ended." }),
  tests: Schema.NullOr(Schema.Array(TestResult)).annotate({
    description:
      "Every test of the folder's `*.test.ts` files, then of `lib/`'s beside it, in file order; null where the typecheck failed or the check stopped.",
  }),
  output: Schema.String.annotate({
    description:
      "What the child printed, stdout then stderr, each cut to its first 64 KiB; empty where it ran past its time.",
  }),
  stopped: Schema.NullOr(Schema.String).annotate({
    description: "Why the check stopped before it ended; null where it ended.",
  }),
});

export type Checked = typeof Checked.Type;

/** Checks the watcher whose `main.ts` is in `folder`, an absolute path. */
export const check = Effect.fn("Watchers.check")(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  if (!path.isAbsolute(folder))
    return yield* new CheckRefused({ message: `The path must be absolute: ${folder}` });
  if (!(yield* fs.exists(path.join(folder, "main.ts"))))
    return yield* new CheckRefused({ message: `${folder} holds no main.ts.` });
  const located = yield* Toolchain.locate().pipe(
    Effect.mapError((missing) => new CheckRefused({ message: missing.message })),
  );
  if (path.basename(folder) === LIB)
    return yield* new CheckRefused({
      message: `${folder} is named ${LIB}, which is the Star's utilities beside its watchers.`,
    });
  const { files, entry } = layoutOf(
    path.basename(folder),
    yield* filesOf(folder),
    yield* libOf(path.dirname(folder)),
  );
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "pult-watcher-check-" });
  const copy = yield* copyVersion(scratch, "watcher", files);
  const resultFile = path.join(scratch, "result.json");
  const executable = yield* HostProcess.ExecutablePath;
  const ran = yield* runner.run({
    command: executable,
    args: [
      ...(located.fromSource ? ["--experimental-strip-types"] : []),
      located.child,
      copy,
      entry,
      located.packageEntry,
      located.effectRoot,
      located.libDir,
      resultFile,
    ],
    cwd: scratch,
    // The installed app's executable is Electron's, which runs as Node with this.
    env: { ELECTRON_RUN_AS_NODE: "1" },
    timeout: CHILD_DEADLINE_MS,
    timeoutBehavior: "timedOutResult",
    maxOutputBytes: OUTPUT_BYTES,
    outputMode: "truncate",
  });
  const output = [ran.stdout, ran.stderr].filter((each) => each.trim() !== "").join("\n");
  const stoppedBy = (stopped: string): Checked => ({
    folder,
    typecheck: null,
    tests: null,
    output,
    stopped,
  });
  if (ran.timedOut)
    return stoppedBy(
      `It ran past ${CHILD_DEADLINE_MS / 60_000} minutes and was stopped: the typecheck or a test did not end.`,
    );
  if (ran.code !== 0 || !(yield* fs.exists(resultFile)))
    return stoppedBy(`Its process exited with ${String(ran.code)} before it ended.`);
  const result = yield* decodeChildResult(yield* fs.readFileString(resultFile));
  return {
    folder,
    typecheck: { passed: result.diagnostics === "", diagnostics: result.diagnostics },
    tests: result.tests,
    output,
    stopped: null,
  } satisfies Checked;
});
