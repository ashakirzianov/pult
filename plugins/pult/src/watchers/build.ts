/**
 * The server build's plugin writing `dist/watcher/`, what the watcher typecheck reads beside a
 * version (the bundle holds Effect without declarations): `package/` with `@pult/watcher`'s sources,
 * `effect/` with Effect's declarations they reach. It stops the build where the package fails its check.
 */
import { declarations } from "./typecheck.ts";

/** What the pack's bundler needs of a plugin here: an asset emitted once the bundle is written. */
interface PackPlugin {
  readonly name: string;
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
  async generateBundle() {
    // Loaded only when the server is packed, not by every read of its config.
    const { default: TS } = await import("typescript");
    const packageDir = TS.sys.resolvePath(new URL("./package", import.meta.url).pathname);
    const effectRoot = TS.sys.realpath!(
      TS.sys.resolvePath(new URL("../../node_modules/effect", import.meta.url).pathname),
    );
    const { diagnostics, files } = declarations({
      ts: TS,
      packageEntry: `${packageDir}/index.ts`,
      effectRoot,
    });
    if (diagnostics !== "") throw new Error(`@pult/watcher does not typecheck:\n${diagnostics}`);
    const emit = (fileName: string, from: string) => {
      const source = TS.sys.readFile(from);
      if (source === undefined) throw new Error(`${from} could not be read.`);
      this.emitFile({ type: "asset", fileName, source });
    };
    // The package's sources are modules, as the plugin's own `package.json` says of them.
    this.emitFile({ type: "asset", fileName: "watcher/package.json", source: '{ "type": "module" }\n' });
    emit("watcher/effect/package.json", `${effectRoot}/package.json`);
    for (const file of files) {
      const real = TS.sys.realpath!(file);
      if (real.startsWith(`${packageDir}/`))
        emit(`watcher/package/${real.slice(packageDir.length + 1)}`, real);
      else if (real.startsWith(`${effectRoot}/`))
        emit(`watcher/effect/${real.slice(effectRoot.length + 1)}`, real);
      else
        throw new Error(`@pult/watcher reaches ${file}, beyond its sources and Effect's declarations.`);
    }
  },
});
