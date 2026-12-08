/**
 * A Star's watchers as its folder holds them (design §5 and §7): each `<name>.watcher/` with a
 * `main.ts`, switched off by `enabled: false` in its `bundle.md`. A version is the content of its
 * `.ts` files, with its Star's `lib/` beside them where there is one, copied into the plugin's state
 * under its hash and imported from there, since Node keeps a module by its path for the life of the process.
 */
import { Digest, Effect, FileSystem, Path } from "../host.ts";
import { frontMatter } from "../stars/record.ts";
import { toJson } from "./store.ts";

const WATCHER_SUFFIX = ".watcher";
/** A Star's own utilities, which its watchers import by `../lib/<file>.ts` (generic Star design §3). */
export const LIB = "lib";

/** A watcher's name names its state and record files: one path segment of plain characters. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export interface WatcherFile {
  /** Relative to the watcher's folder, `/`-separated. */
  readonly path: string;
  readonly text: string;
}

/**
 * A version's files, by path, and its `main.ts` among them: the watcher's files alone, or, where its
 * Star has a `lib/`, the watcher's folder by its name with `lib/` beside it.
 */
export interface Layout {
  readonly files: ReadonlyArray<WatcherFile>;
  /** `main.ts`, or `<folder>/main.ts` beside `lib/`. */
  readonly entry: string;
}

export const layoutOf = (
  folder: string,
  files: ReadonlyArray<WatcherFile>,
  lib: ReadonlyArray<WatcherFile>,
): Layout =>
  lib.length === 0
    ? { files, entry: "main.ts" }
    : {
        files: [
          ...files.map((file) => ({ ...file, path: `${folder}/${file.path}` })),
          ...lib.map((file) => ({ ...file, path: `${LIB}/${file.path}` })),
        ],
        entry: `${folder}/main.ts`,
      };

/** The `.ts` files of the `lib/` beside a watcher's folder, `root` the folder holding both; none where there is no `lib/`. */
export const libOf = Effect.fn("Watchers.libOf")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lib = path.join(root, LIB);
  if (!(yield* fs.exists(lib)) || (yield* fs.stat(lib)).type !== "Directory") return [];
  return yield* filesOf(lib);
});

/** Where a version's `main.ts` is: at its top, or in its watcher's folder beside `lib/` (`layoutOf`). */
export const entryOf = Effect.fn("Watchers.entryOf")(function* (version: string, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return (yield* fs.exists(path.join(version, "main.ts")))
    ? "main.ts"
    : `${name}${WATCHER_SUFFIX}/main.ts`;
});

export interface Found {
  readonly name: string;
  readonly folder: string;
  readonly enabled: boolean;
  /** Its version's files, by path (`layoutOf`). */
  readonly files: ReadonlyArray<WatcherFile>;
}

/** Whether a watcher's head switches it off: `enabled: false` in its front matter. */
const isEnabled = (head: string | undefined): boolean => {
  const matter = head === undefined ? undefined : frontMatter(head);
  return !(matter?.lines.some((line) => /^enabled:\s*false\s*(#.*)?$/.test(line)) ?? false);
};

/** The watchers of the Star whose folder is `root`, by name. */
export const find = Effect.fn("Watchers.find")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found: Array<Found> = [];
  const lib = yield* libOf(root);
  for (const entry of yield* fs.readDirectoryEntries(root)) {
    if (entry.type !== "Directory" || !entry.name.endsWith(WATCHER_SUFFIX)) continue;
    const name = entry.name.slice(0, -WATCHER_SUFFIX.length);
    const folder = path.join(root, entry.name);
    if (!NAME.test(name)) {
      yield* Effect.logWarning(
        "A watcher's folder is skipped: its name is not letters, digits, `-` and `_`, starting with a letter or a digit.",
        { folder },
      );
      continue;
    }
    if (!(yield* fs.exists(path.join(folder, "main.ts")))) continue;
    const headPath = path.join(folder, "bundle.md");
    const head = (yield* fs.exists(headPath)) ? yield* fs.readFileString(headPath) : undefined;
    found.push({
      name,
      folder,
      enabled: isEnabled(head),
      files: layoutOf(entry.name, yield* filesOf(folder), lib).files,
    });
  }
  return found.sort((left, right) => (left.name < right.name ? -1 : 1));
});

/** A watcher's `.ts` files under `folder`, by path, leaving out dot files and `node_modules`. */
export const filesOf = Effect.fn("Watchers.filesOf")(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: Array<WatcherFile> = [];
  const folders = [""];
  for (let relative = folders.pop(); relative !== undefined; relative = folders.pop()) {
    for (const child of yield* fs.readDirectoryEntries(path.join(folder, relative))) {
      if (child.name.startsWith(".") || child.name === "node_modules") continue;
      const at = relative === "" ? child.name : `${relative}/${child.name}`;
      if (child.type === "Directory") folders.push(at);
      else if (child.type === "File" && child.name.endsWith(".ts"))
        files.push({ path: at, text: yield* fs.readFileString(path.join(folder, at)) });
    }
  }
  return files.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
});

/**
 * A version's name: the hash of its Star, its name and its files, so two watchers never share a
 * module. A Star with no `lib/` hashes its watcher's files alone.
 */
export const versionOf = Effect.fn("Watchers.versionOf")(function* (
  starId: string,
  watcher: Pick<Found, "name" | "files">,
) {
  const digest = yield* Digest.Digest;
  const bytes = new TextEncoder().encode(yield* toJson([starId, watcher.name, watcher.files]));
  return (yield* digest.digestHex(Digest.sha256, bytes)).slice(0, 16);
});

/** Copies the files into `<versions>/<version>/`, once: written aside, then moved in whole. */
export const copyVersion = Effect.fn("Watchers.copyVersion")(function* (
  versions: string,
  version: string,
  files: ReadonlyArray<WatcherFile>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.join(versions, version);
  if (yield* fs.exists(target)) return target;
  yield* fs.makeDirectory(versions, { recursive: true });
  const aside = yield* fs.makeTempDirectory({ directory: versions, prefix: `.${version}-` });
  // Node and the typecheck read the files as modules, as `@pult/watcher` is.
  yield* fs.writeFileString(path.join(aside, "package.json"), '{ "type": "module" }\n');
  for (const file of files) {
    const at = path.join(aside, ...file.path.split("/"));
    yield* fs.makeDirectory(path.dirname(at), { recursive: true });
    yield* fs.writeFileString(at, file.text);
  }
  yield* fs.rename(aside, target);
  return target;
});

/** The global through which `@pult/watcher` above the versions hands a watcher the runtime's own module. */
export const PACKAGE_GLOBAL = "pult/watcher";

/**
 * Writes `<watchers>/node_modules/@pult/watcher`, which every version finds above it as Node
 * resolves a package: a module exporting `names` from the runtime's package (`./package/index.ts`).
 */
export const writePackageShim = Effect.fn("Watchers.writePackageShim")(function* (
  watchers: string,
  names: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = path.join(watchers, "node_modules", "@pult", "watcher");
  yield* fs.makeDirectory(folder, { recursive: true });
  const manifest = yield* toJson({ name: "@pult/watcher", type: "module", exports: "./index.js" });
  const global = yield* toJson(PACKAGE_GLOBAL);
  yield* fs.writeFileString(path.join(folder, "package.json"), `${manifest}\n`);
  yield* fs.writeFileString(
    path.join(folder, "index.js"),
    [
      "// Written by Pult's watcher runtime: the runtime's own `@pult/watcher`, which it set before importing any watcher.",
      `const runtime = globalThis[Symbol.for(${global})];`,
      'if (runtime === undefined) throw new Error("@pult/watcher is imported outside Pult\'s watcher runtime.");',
      `export const { ${names.join(", ")} } = runtime;`,
      "",
    ].join("\n"),
  );
});
