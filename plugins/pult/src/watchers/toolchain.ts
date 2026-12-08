/**
 * The typecheck's toolchain: the compiler, kept out of the server's bundle and imported when a version
 * is first checked, and `@pult/watcher`'s sources with Effect's declarations, which the built server
 * finds in `dist/watcher/` (`./build.ts`) and a server run from source finds in the plugin; there
 * too the guide's files, the template Star creation copies, and `pult_watcher_check`'s child.
 */
import { Effect, FileSystem, Path, Schema } from "../host.ts";
import type { Toolchain } from "./typecheck.ts";

export type { Toolchain };

export class ToolchainMissing extends Schema.TaggedError<ToolchainMissing>()("ToolchainMissing", {
  message: Schema.String,
}) {}

/** Where the typecheck's files are, with the guide's, the template's and the check's child, found as `load` finds them. */
export interface Located {
  /** `@pult/watcher`'s entry, `package/index.ts`. */
  readonly packageEntry: string;
  /** Effect's package folder, holding its `package.json` and the declarations under `dist/`. */
  readonly effectRoot: string;
  /** The compiler's default libraries the typecheck reads. */
  readonly libDir: string;
  /** The guide's folder: `authoring.md` and the worked example (`./guide/`). */
  readonly guide: string;
  /** The template Star, the folder creation copies into each new Star's (`./generic.star/`). */
  readonly template: string;
  /** `pult_watcher_check`'s child, a module Node runs (`./checkChild.ts`). */
  readonly child: string;
  /** The server runs from its sources, not its bundle. */
  readonly fromSource: boolean;
}

export const locate = Effect.fn("Watchers.locateToolchain")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const here = yield* path.fromFileUrl(new URL(".", import.meta.url));
  const candidates: ReadonlyArray<Located> = [
    // The server's bundle: this module is a chunk of `dist/`.
    {
      packageEntry: path.join(here, "watcher", "package", "index.ts"),
      effectRoot: path.join(here, "watcher", "effect"),
      libDir: path.join(here, "watcher", "lib"),
      guide: path.join(here, "watcher", "guide"),
      template: path.join(here, "watcher", "generic.star"),
      child: path.join(here, "watcherCheck.mjs"),
      fromSource: false,
    },
    // The plugin's source: this module is `src/watchers/toolchain.ts`.
    {
      packageEntry: path.join(here, "package", "index.ts"),
      effectRoot: path.join(here, "..", "..", "node_modules", "effect"),
      libDir: path.join(here, "..", "..", "node_modules", "typescript", "lib"),
      guide: path.join(here, "guide"),
      template: path.join(here, "generic.star"),
      child: path.join(here, "checkChild.ts"),
      fromSource: true,
    },
  ];
  for (const candidate of candidates)
    if (
      (yield* fs.exists(candidate.packageEntry)) &&
      (yield* fs.exists(path.join(candidate.effectRoot, "package.json")))
    )
      return candidate;
  return yield* new ToolchainMissing({
    message: `@pult/watcher's sources and Effect's declarations are in none of ${candidates.map((each) => each.packageEntry).join(", ")}.`,
  });
});

export const load = Effect.fn("Watchers.loadToolchain")(function* () {
  const { packageEntry, effectRoot, libDir } = yield* locate();
  // A CommonJS package, whose exports Node hands an import as its default.
  const { default: ts } = yield* Effect.tryPromise({
    try: () => import("typescript"),
    catch: (cause) =>
      new ToolchainMissing({ message: `The TypeScript compiler did not load: ${String(cause)}` }),
  });
  return { ts, packageEntry, effectRoot, libDir } satisfies Toolchain;
});
