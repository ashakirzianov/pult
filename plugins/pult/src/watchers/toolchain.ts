/**
 * The typecheck's toolchain: the compiler, kept out of the server's bundle and imported when a version
 * is first checked, and `@pult/watcher`'s sources with Effect's declarations, which the built server
 * finds in `dist/watcher/` (`./build.ts`) and a server run from source finds in the plugin.
 */
import { Effect, FileSystem, Path, Schema } from "../host.ts";
import type { Toolchain } from "./typecheck.ts";

export type { Toolchain };

export class ToolchainMissing extends Schema.TaggedError<ToolchainMissing>()("ToolchainMissing", {
  message: Schema.String,
}) {}

export const load = Effect.fn("Watchers.loadToolchain")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const here = yield* path.fromFileUrl(new URL(".", import.meta.url));
  const candidates = [
    // The server's bundle: this module is a chunk of `dist/`.
    {
      packageEntry: path.join(here, "watcher", "package", "index.ts"),
      effectRoot: path.join(here, "watcher", "effect"),
    },
    // The plugin's source: this module is `src/watchers/toolchain.ts`.
    {
      packageEntry: path.join(here, "package", "index.ts"),
      effectRoot: path.join(here, "..", "..", "node_modules", "effect"),
    },
  ];
  let found: Omit<Toolchain, "ts"> | undefined;
  for (const candidate of candidates)
    if (
      (yield* fs.exists(candidate.packageEntry)) &&
      (yield* fs.exists(path.join(candidate.effectRoot, "package.json")))
    ) {
      found = candidate;
      break;
    }
  if (found === undefined)
    return yield* new ToolchainMissing({
      message: `@pult/watcher's sources and Effect's declarations are in none of ${candidates.map((each) => each.packageEntry).join(", ")}.`,
    });
  // A CommonJS package, whose exports Node hands an import as its default.
  const { default: ts } = yield* Effect.tryPromise({
    try: () => import("typescript"),
    catch: (cause) =>
      new ToolchainMissing({ message: `The TypeScript compiler did not load: ${String(cause)}` }),
  });
  return { ts, ...found } satisfies Toolchain;
});
