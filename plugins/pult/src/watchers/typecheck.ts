/**
 * A version's typecheck (design §5): its `main.ts` with no Node types, its files importing only each
 * other and `@pult/watcher`, those reaching only Effect's declarations, and its Star's `lib/` only itself
 * and `@pult/watcher`. A fence, not a wall: the import trusts it. The build ships what it reads (`./build.ts`).
 */
import type TS from "typescript";

/** Where the check finds what a watcher's version sees besides its own files. */
export interface Toolchain {
  readonly ts: typeof TS;
  /** `@pult/watcher`'s entry, `package/index.ts`. */
  readonly packageEntry: string;
  /** Effect's package folder, holding its `package.json` and the declarations under `dist/`. */
  readonly effectRoot: string;
  /** The folder of the compiler's `lib.*.d.ts` the options name, and those they reference. */
  readonly libDir: string;
}

/** The repository's own strictness, for files Node runs by stripping their types. */
const options = (ts: typeof TS): TS.CompilerOptions => ({
  target: ts.ScriptTarget.ES2024,
  lib: ["lib.es2024.d.ts"],
  types: [],
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  noEmit: true,
  allowImportingTsExtensions: true,
  erasableSyntaxOnly: true,
  verbatimModuleSyntax: true,
  strict: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noImplicitOverride: true,
  skipLibCheck: true,
  noEmitOnError: true,
});

const inside = (folder: string, file: string) => file.startsWith(`${folder}/`);

/** Parsed once per process: the lib, the package and Effect's declarations do not change under a running server. */
const shared = new Map<string, TS.SourceFile>();

/**
 * A compiler host whose resolution holds the fence; `versionDir` undefined checks the package alone.
 * `starLib`, the Star's `lib/` in the version where it holds one, imports nothing outside itself.
 */
const hostFor = (
  toolchain: Toolchain,
  versionDir: string | undefined,
  starLib?: string,
): TS.CompilerHost => {
  const { ts } = toolchain;
  const compilerOptions = options(ts);
  const host = ts.createCompilerHost(compilerOptions, true);
  host.getDefaultLibLocation = () => toolchain.libDir;
  host.getDefaultLibFileName = (options) =>
    `${toolchain.libDir}/${ts.getDefaultLibFileName(options)}`;
  const read = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, fresh) => {
    if (versionDir !== undefined && inside(versionDir, fileName))
      return read(fileName, languageVersion, onError, fresh);
    const known = shared.get(fileName);
    if (known !== undefined) return known;
    const file = read(fileName, languageVersion, onError, fresh);
    if (file !== undefined) shared.set(fileName, file);
    return file;
  };
  const effectFile = (specifier: string): string | undefined => {
    const sub = specifier === "effect" ? "index" : specifier.slice("effect/".length);
    return [
      `${toolchain.effectRoot}/dist/${sub}.d.ts`,
      `${toolchain.effectRoot}/dist/${sub}/index.d.ts`,
    ].find((candidate) => host.fileExists(candidate));
  };
  host.resolveModuleNameLiterals = (literals, containingFile, _redirected, settings, sourceFile) =>
    literals.map((literal): TS.ResolvedModuleWithFailedLookupLocations => {
      const specifier = literal.text;
      const none = { resolvedModule: undefined };
      if (versionDir !== undefined && inside(versionDir, containingFile)) {
        if (specifier === "@pult/watcher")
          return {
            resolvedModule: {
              resolvedFileName: toolchain.packageEntry,
              extension: ts.Extension.Ts,
              isExternalLibraryImport: false,
            },
          };
        if (!specifier.startsWith("./") && !specifier.startsWith("../")) return none;
      } else if (specifier === "effect" || specifier.startsWith("effect/")) {
        const resolvedFileName = effectFile(specifier);
        return resolvedFileName === undefined
          ? none
          : {
              resolvedModule: {
                resolvedFileName,
                extension: ts.Extension.Dts,
                isExternalLibraryImport: true,
              },
            };
      }
      const mode = ts.getModeForUsageLocation(sourceFile, literal, settings);
      const resolved = ts.resolveModuleName(
        specifier,
        containingFile,
        settings,
        host,
        undefined,
        undefined,
        mode,
      );
      const target = resolved.resolvedModule?.resolvedFileName;
      // A version's relative import stays inside the version, and `lib/`'s inside `lib/`.
      const fence =
        starLib !== undefined && inside(starLib, containingFile)
          ? starLib
          : versionDir !== undefined && inside(versionDir, containingFile)
            ? versionDir
            : undefined;
      if (fence !== undefined && (target === undefined || !inside(fence, target))) return none;
      return resolved;
    });
  return host;
};

/**
 * What the compiler says of a version's `roots`, its `main.ts` where none are named, and what they
 * import, paths relative to `watcherDir`, the watcher's folder in the version: the version itself, or
 * a folder of its own with the Star's `lib/` beside it. Empty when it passes. `pult_watcher_check`
 * names the tests too.
 */
export const typecheck = (
  toolchain: Toolchain,
  versionDir: string,
  watcherDir: string = versionDir,
  roots: ReadonlyArray<string> = ["main.ts"],
): string => {
  const { ts } = toolchain;
  const host = hostFor(
    toolchain,
    versionDir,
    watcherDir === versionDir ? undefined : `${versionDir}/lib`,
  );
  const program = ts.createProgram({
    rootNames: roots.map((root) => `${watcherDir}/${root}`),
    options: options(ts),
    host,
  });
  const diagnostics = ts.formatDiagnostics(ts.getPreEmitDiagnostics(program), {
    getCanonicalFileName: (fileName) => fileName,
    getCurrentDirectory: () => watcherDir,
    getNewLine: () => "\n",
  });
  // What resolution does not see, a `/// <reference>`, the fence refuses here.
  const allowed = [
    versionDir,
    toolchain.packageEntry.slice(0, toolchain.packageEntry.lastIndexOf("/")),
    toolchain.effectRoot,
    ts.sys.realpath?.(toolchain.effectRoot) ?? toolchain.effectRoot,
  ];
  const beyond = program
    .getSourceFiles()
    .filter(
      (file) =>
        !program.isSourceFileDefaultLibrary(file) &&
        !allowed.some((folder) => inside(folder, file.fileName)),
    )
    .map(
      (file) => `It reaches ${file.fileName}, beyond its own files, @pult/watcher and Effect.\n`,
    );
  return diagnostics + beyond.join("");
};

/**
 * The files the check reads besides a version's own, for the build to ship: the package's sources and
 * Effect's declarations it reaches, and the compiler's default libraries, in `libDir`.
 */
export const declarations = (
  toolchain: Toolchain,
): {
  readonly diagnostics: string;
  readonly files: ReadonlyArray<string>;
  readonly libs: ReadonlyArray<string>;
} => {
  const { ts } = toolchain;
  const host = hostFor(toolchain, undefined);
  const program = ts.createProgram({
    rootNames: [toolchain.packageEntry],
    options: options(ts),
    host,
  });
  const diagnostics = ts.formatDiagnostics(ts.getPreEmitDiagnostics(program), {
    getCanonicalFileName: (fileName) => fileName,
    getCurrentDirectory: () => toolchain.effectRoot,
    getNewLine: () => "\n",
  });
  const sources = program.getSourceFiles();
  const files = sources
    .filter((file) => !program.isSourceFileDefaultLibrary(file))
    .map((file) => file.fileName);
  const libs = sources
    .filter((file) => program.isSourceFileDefaultLibrary(file))
    .map((file) => file.fileName);
  return { diagnostics, files, libs };
};
