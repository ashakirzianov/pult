/**
 * The server build's plugin writing `dist/watcher/`: `@pult/watcher`'s sources, the Effect declarations
 * they reach (the bundle has none), the compiler's default libraries the typecheck reads (the packed
 * app's `typescript` has none), `pult_watcher_guide`'s files and the template Star creation copies;
 * and `pult_watcher_check`'s child as `dist/watcherCheck.mjs`. It stops the build on a failed check.
 */
import { declarations } from "./typecheck.ts";

/** What the pack's bundler needs of a plugin here: a chunk and assets emitted beside the bundle. */
interface PackPlugin {
  readonly name: string;
  readonly buildStart: (this: {
    readonly emitFile: (file: {
      readonly type: "chunk";
      readonly id: string;
      readonly fileName: string;
    }) => string;
  }) => void;
  readonly generateBundle: (this: {
    readonly emitFile: (file: {
      readonly type: "asset";
      readonly fileName: string;
      readonly source: string;
    }) => string;
  }) => Promise<void>;
}

export const watcherFilesPlugin = (): PackPlugin => ({
  name: "pult:watcher-files",
  buildStart() {
    this.emitFile({
      type: "chunk",
      id: new URL("./checkChild.ts", import.meta.url).pathname,
      fileName: "watcherCheck.mjs",
    });
  },
  async generateBundle() {
    // Loaded only when the server is packed, not by every read of its config.
    const { default: TS } = await import("typescript");
    const packageDir = TS.sys.resolvePath(new URL("./package", import.meta.url).pathname);
    const effectRoot = TS.sys.realpath!(
      TS.sys.resolvePath(new URL("../../node_modules/effect", import.meta.url).pathname),
    );
    const libDir = TS.sys.resolvePath(TS.getDefaultLibFilePath({}).replace(/\/[^/]+$/, ""));
    const { diagnostics, files, libs } = declarations({
      ts: TS,
      packageEntry: `${packageDir}/index.ts`,
      effectRoot,
      libDir,
    });
    if (diagnostics !== "") throw new Error(`@pult/watcher does not typecheck:\n${diagnostics}`);
    const emit = (fileName: string, from: string) => {
      const source = TS.sys.readFile(from);
      if (source === undefined) throw new Error(`${from} could not be read.`);
      this.emitFile({ type: "asset", fileName, source });
    };
    // The package's sources are modules, as the plugin's own `package.json` says of them.
    this.emitFile({
      type: "asset",
      fileName: "watcher/package.json",
      source: '{ "type": "module" }\n',
    });
    emit("watcher/effect/package.json", `${effectRoot}/package.json`);
    for (const file of files) {
      const real = TS.sys.realpath!(file);
      if (real.startsWith(`${packageDir}/`))
        emit(`watcher/package/${real.slice(packageDir.length + 1)}`, real);
      else if (real.startsWith(`${effectRoot}/`))
        emit(`watcher/effect/${real.slice(effectRoot.length + 1)}`, real);
      else
        throw new Error(
          `@pult/watcher reaches ${file}, beyond its sources and Effect's declarations.`,
        );
    }
    for (const lib of libs) {
      if (!lib.startsWith(`${libDir}/`))
        throw new Error(`The typecheck reads ${lib}, outside the compiler's libraries.`);
      emit(`watcher/lib/${lib.slice(libDir.length + 1)}`, lib);
    }
    for (const folder of ["guide", "generic.star"]) {
      const dir = TS.sys.resolvePath(new URL(`./${folder}`, import.meta.url).pathname);
      for (const file of TS.sys.readDirectory(dir))
        emit(`watcher/${folder}/${file.slice(dir.length + 1)}`, file);
    }
  },
});
