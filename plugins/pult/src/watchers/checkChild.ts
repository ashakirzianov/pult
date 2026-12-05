// @effect-diagnostics nodeBuiltinImport:off - a plain Node program, run apart from the server.
// @effect-diagnostics globalTimers:off - each test's deadline is a plain timer, outside any Effect.
/**
 * `pult_watcher_check`'s child (`./check.ts`): typechecks a copy of a watcher with its tests as the
 * runtime does at load, then, if that passes, runs each `*.test.ts` file's tests one at a time, and
 * writes the result as JSON. Args: the copy, in a folder of its own, above which the child writes
 * `@pult/watcher`'s shim; the package's entry, Effect's root, the libraries' folder, the result file.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Package from "./package/index.ts";
import { type Test, TESTS_GLOBAL } from "./package/testing.ts";
import { typecheck } from "./typecheck.ts";

/** One test's verdict; `name` null where its file's import threw. */
export interface TestResult {
  readonly file: string;
  readonly name: string | null;
  readonly passed: boolean;
  readonly error: string | null;
}

export interface ChildResult {
  /** The compiler's diagnostics; empty when the typecheck passes. */
  readonly diagnostics: string;
  /** Null where the typecheck failed, so no test ran. */
  readonly tests: ReadonlyArray<TestResult> | null;
}

const TEST_DEADLINE_MS = 60_000;

/**
 * `./versions.ts`'s `PACKAGE_GLOBAL`, through which the shim above the copy hands a watcher
 * `@pult/watcher`; spelt here, as the shim is, since that module reaches the server's.
 */
const PACKAGE_GLOBAL = "pult/watcher";

const [given, packageEntry, effectRoot, libDir, resultFile] = process.argv.slice(2);
if (
  given === undefined ||
  packageEntry === undefined ||
  effectRoot === undefined ||
  libDir === undefined ||
  resultFile === undefined
)
  throw new Error(
    "Usage: <the copy> <@pult/watcher's entry> <Effect's root> <the libraries' folder> <result file>",
  );
// Node imports a module by its real path, so the stacks name that.
const copy = await NodeFSP.realpath(given);
const prefixes = [`${NodeURL.pathToFileURL(copy).href}/`, `${copy}/`];

// `@pult/watcher`'s shim, written as the runtime writes its own (`./versions.ts`, `writePackageShim`) but
// with no guard, since this program sets the global first; the tests import this module through it.
const shim = NodePath.join(NodePath.dirname(copy), "node_modules", "@pult", "watcher");
await NodeFSP.mkdir(shim, { recursive: true });
await NodeFSP.writeFile(
  NodePath.join(shim, "package.json"),
  `${JSON.stringify({ name: "@pult/watcher", type: "module", exports: "./index.js" })}\n`,
);
await NodeFSP.writeFile(
  NodePath.join(shim, "index.js"),
  `export const { ${Object.keys(Package).join(", ")} } = globalThis[Symbol.for(${JSON.stringify(PACKAGE_GLOBAL)})];\n`,
);

/** An error's message and its stack's frames in the watcher's own files, by their paths in it. */
const describe = (error: unknown): string => {
  const relative = (text: string) =>
    prefixes.reduce((each, prefix) => each.split(prefix).join(""), text);
  if (!(error instanceof Error)) return relative(String(error));
  const frames = (error.stack ?? "")
    .split("\n")
    .slice(1)
    .filter((line) => prefixes.some((prefix) => line.includes(prefix)));
  return relative([`${error.name}: ${error.message}`, ...frames].join("\n"));
};

const testFiles = (await NodeFSP.readdir(copy, { recursive: true }))
  .filter((file) => file.endsWith(".test.ts") && !file.split("/").includes("node_modules"))
  .sort();

const { default: ts } = await import("typescript");
const diagnostics = typecheck({ ts, packageEntry, effectRoot, libDir }, copy, [
  "main.ts",
  ...testFiles,
]);

/** A promise a test file or a test did not await, rejected while it ran: it fails that one. */
let stray: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  stray.push(reason);
});
/** Whatever went astray while `run` ran, a turn of the event loop after it settled. */
const settled = async (run: () => Promise<unknown>) => {
  stray = [];
  let failure: { readonly error: unknown } | null = null;
  try {
    await run();
  } catch (error) {
    failure = { error };
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (failure === null && stray.length > 0)
    failure = {
      error: new Error(`A promise it did not await was rejected: ${describe(stray[0])}`),
    };
  return failure;
};

let tests: Array<TestResult> | null = null;
if (diagnostics === "") {
  tests = [];
  (globalThis as Record<symbol, unknown>)[Symbol.for(PACKAGE_GLOBAL)] = Package;
  for (const file of testFiles) {
    const declared: Array<Test> = [];
    (globalThis as Record<symbol, unknown>)[Symbol.for(TESTS_GLOBAL)] = declared;
    const imported = await settled(() => import(NodeURL.pathToFileURL(`${copy}/${file}`).href));
    if (imported !== null) {
      tests.push({ file, name: null, passed: false, error: describe(imported.error) });
      continue;
    }
    for (const { name, body } of declared) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`It ran past ${TEST_DEADLINE_MS / 1000} seconds.`)),
          TEST_DEADLINE_MS,
        );
      });
      const failed = await settled(() => Promise.race([Promise.resolve().then(body), deadline]));
      clearTimeout(timer);
      tests.push({
        file,
        name,
        passed: failed === null,
        error: failed === null ? null : describe(failed.error),
      });
    }
  }
}

await NodeFSP.writeFile(resultFile, JSON.stringify({ diagnostics, tests } satisfies ChildResult));
// A test may leave a timer or a promise behind.
process.exit(0);
