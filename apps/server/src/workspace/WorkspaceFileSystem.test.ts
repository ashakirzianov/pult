// oxlint-disable effecttsgo/node-builtin-import -- FileSystem cannot report sub-millisecond mtimes.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

const whitespaceFilePaths =
  HostProcess.Platform.defaultValue() === "win32"
    ? [" report.txt"]
    : [" report.txt", "report.txt ", "\treport.txt\t", " "];

const UNKNOWN_WORKSPACE_PREFIX = "t3code-unknown-workspace-";
const layerKnownWorkspacesTest = Layer.succeed(
  KnownWorkspaces.KnownWorkspaces,
  KnownWorkspaces.KnownWorkspaces.of({
    contains: (realPath) => Effect.succeed(!realPath.includes(UNKNOWN_WORKSPACE_PREFIX)),
    assertContains: (cwd) =>
      cwd.includes(UNKNOWN_WORKSPACE_PREFIX)
        ? Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd }))
        : Effect.void,
  }),
);

const layerTest = WorkspaceFileSystem.layer.pipe(
  Layer.provide(layerKnownWorkspacesTest),
  Layer.provideMerge(WorkspaceEntries.layer),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-files-test-",
    }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-workspace-files-",
  });
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents = "",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
});

it.layer(layerTest, { excludeTestServices: true })("WorkspaceFileSystemLive", (it) => {
  describe("getMetadata", () => {
    it.effect(
      "reports actual kinds for extensionless files, dotfiles, and dotted directories",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "custom-name", "hello");
          yield* writeTextFile(cwd, ".npmrc", "registry=test");
          yield* fs.makeDirectory(path.join(cwd, "folder.ts"));
          const file = path.join(cwd, "custom-name");
          const result = yield* service.getMetadata({
            paths: [
              file,
              path.join(cwd, ".npmrc"),
              path.join(cwd, "folder.ts"),
              file,
              path.join(cwd, "missing"),
              "relative-path",
            ],
          });
          expect(result.entries).toEqual([
            { kind: "file", byteLength: 5 },
            { kind: "file", byteLength: 13 },
            { kind: "directory" },
            { kind: "file", byteLength: 5 },
            null,
            null,
          ]);
        }),
    );

    it.effect("classifies extensionless shell scripts with CRLF shebangs", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const fixtures = {
          lf: "#!/bin/dash\nexit 0\n",
          crlf: "#!/bin/dash\r\nexit 0\r\n",
          other: "#!/usr/bin/run-dash\r\nexit 0\r\n",
        };
        for (const [name, contents] of Object.entries(fixtures)) {
          yield* writeTextFile(cwd, name, contents);
        }
        const result = yield* service.getMetadata({
          paths: Object.keys(fixtures).map((name) => path.join(cwd, name)),
        });
        expect(result.entries).toEqual([
          { kind: "file", byteLength: 19, mimeType: "text/x-shellscript" },
          { kind: "file", byteLength: 21, mimeType: "text/x-shellscript" },
          { kind: "file", byteLength: 29 },
        ]);
      }),
    );

    it.effect("classifies extensionless scripts with versioned Ruby shebangs", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const fixtures = {
          direct: "#!/usr/bin/ruby3.3\nputs 1\n",
          env: "#!/usr/bin/env ruby3.2\nputs 1\n",
          other: "#!/usr/bin/env rubyist\nputs 1\n",
        };
        for (const [name, contents] of Object.entries(fixtures)) {
          yield* writeTextFile(cwd, name, contents);
        }
        const result = yield* service.getMetadata({
          paths: Object.keys(fixtures).map((name) => path.join(cwd, name)),
        });
        expect(result.entries).toEqual([
          { kind: "file", byteLength: fixtures.direct.length, mimeType: "text/x-ruby" },
          { kind: "file", byteLength: fixtures.env.length, mimeType: "text/x-ruby" },
          { kind: "file", byteLength: fixtures.other.length },
        ]);
      }),
    );

    // A file chip for `file://attacker.test/s/a.ts` in an agent's message sent
    // the Windows user's NTLM credentials to attacker.test as it rendered.
    it.effect("never stats a network path", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const statted: Array<string> = [];
        const service = yield* WorkspaceFileSystem.make.pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fs,
              stat: (requestedPath) => {
                statted.push(requestedPath);
                return fs.stat(requestedPath);
              },
            }),
          ),
          Effect.provide(layerKnownWorkspacesTest),
        );
        const paths = [
          "\\\\attacker.test\\s\\a.ts",
          "//attacker.test/s/a.ts",
          "/\\attacker.test\\s",
        ];
        expect((yield* service.getMetadata({ paths })).entries).toEqual([null, null, null]);
        expect(statted).toEqual([]);
      }),
    );
  });

  describe("readFile", () => {
    it.effect("reads UTF-8 files relative to the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/index.ts", "export const answer = 42;\n");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "src/index.ts",
        });

        expect(result).toEqual({
          relativePath: "src/index.ts",
          contents: "export const answer = 42;\n",
          byteLength: 26,
          truncated: false,
          version: (yield* workspaceFileSystem.statEntry({ cwd, relativePath: "src/index.ts" }))
            .version,
        });

        const bomContents = "\uFEFFexport const answer = 42;\n";
        yield* writeTextFile(cwd, "bom.ts", bomContents);
        const bomRead = yield* workspaceFileSystem.readFile({ cwd, relativePath: "bom.ts" });
        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "bom.ts",
          contents: bomRead.contents.replace("42", "43"),
        });
        const fs = yield* FileSystem.FileSystem;
        const saved = yield* fs.readFile(`${cwd}/bom.ts`);
        expect([...saved]).toEqual([...new TextEncoder().encode(bomContents.replace("42", "43"))]);

        yield* writeTextFile(cwd, "report.txt", "ordinary file");
        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(cwd, relativePath, "whitespace file");
          const read = yield* workspaceFileSystem.readFile({ cwd, relativePath });
          expect(read.contents).toBe("whitespace file");
          expect(read.relativePath).toBe(relativePath);
        }
      }),
    );

    it.effect("reads host files outside the workspace root by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        yield* writeTextFile(outsideDir, "cleanup-report.md", "# Report\n");
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: absolutePath,
        });

        expect(result).toEqual({
          relativePath: absolutePath,
          contents: "# Report\n",
          byteLength: 9,
          truncated: false,
          version: (yield* workspaceFileSystem.statEntry({ cwd, relativePath: absolutePath }))
            .version,
        });

        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(outsideDir, relativePath, "whitespace file");
          const requestedPath = path.join(outsideDir, relativePath);
          const read = yield* workspaceFileSystem.readFile({ cwd, relativePath: requestedPath });
          expect(read.contents).toBe("whitespace file");
          expect(read.relativePath).toBe(requestedPath);
        }
      }),
    );

    it.effect("reads ~/.claude/CLAUDE.md from the server home outside the workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const home = yield* makeTempDir;
        const relativePath = "~/.claude/CLAUDE.md";
        yield* writeTextFile(home, ".claude/CLAUDE.md", "# Notes\n");
        yield* writeTextFile(cwd, "~/.claude/CLAUDE.md", "Workspace decoy\n");

        const result = yield* workspaceFileSystem
          .readFile({ cwd, relativePath })
          .pipe(Effect.provideService(HostProcess.HomeDirectory, home));

        expect(result).toEqual({
          relativePath,
          contents: "# Notes\n",
          byteLength: 8,
          truncated: false,
          version: expect.any(String),
        });
      }),
    );

    it.effect("gives truncated contents no version to write back over", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "large.log", "x".repeat(1024 * 1024 + 1));

        const result = yield* workspaceFileSystem.readFile({ cwd, relativePath: "large.log" });

        expect(result.truncated).toBe(true);
        expect(result.contents).toHaveLength(1024 * 1024);
        expect(result.version).toBeUndefined();
      }),
    );

    it.effect("does not read server state files", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(config.secretsDir, "example.bin", "example\n");
        yield* writeTextFile(config.stateDir, "statev2.sqlite", "example\n");

        for (const input of [
          { cwd, relativePath: path.join(config.secretsDir, "example.bin") },
          { cwd: config.stateDir, relativePath: "statev2.sqlite" },
        ]) {
          const error = yield* workspaceFileSystem.readFile(input).pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        }
        const metadata = yield* workspaceFileSystem.getMetadata({
          paths: [
            path.join(config.secretsDir, "example.bin"),
            path.join(config.stateDir, "statev2.sqlite"),
            config.stateDir,
          ],
        });
        expect(metadata.entries).toEqual([null, null, { kind: "directory" }]);
      }),
    );

    // Agents on Windows copy paths from Git Bash, which prints `C:\x` as `/c/x`.
    it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
      "reads a Git Bash drive path on Windows",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const filePath = path.join(yield* fs.realPath(yield* makeTempDir), "notes.md");
          yield* fs.writeFileString(filePath, "# Notes\n");
          const gitBashPath = `/${filePath[0]!.toLowerCase()}${filePath.slice(2).replaceAll("\\", "/")}`;

          expect((yield* service.getMetadata({ paths: [gitBashPath] })).entries).toEqual([
            { kind: "file", byteLength: 8 },
          ]);
          const result = yield* service.readFile({ cwd, relativePath: gitBashPath });
          expect(result).toMatchObject({ contents: "# Notes\n", truncated: false });
        }),
    );

    it.effect("refuses a network path outside the workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;

        const error = yield* workspaceFileSystem
          .readFile({ cwd: "//nas.test/share/project", relativePath: "//attacker.test/s/a.md" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
      }),
    );

    // This resolves inside the project, but Windows reads `\\?\` paths as
    // written, so realpath on the raw string signed in to attacker.test.
    it.effect("reads the network path it checked", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.make.pipe(
          Effect.provide(Layer.merge(layerKnownWorkspacesTest, NodePath.layerWin32)),
        );
        const targets: Array<string> = [];
        // Rejects without touching the filesystem, so a Windows runner never looks the share up.
        yield* workspaceFileSystem
          .readFile({
            cwd: "\\\\?\\UNC\\nas.test\\share\\project",
            relativePath: "\\\\?\\UNC\\attacker.test\\s\\..\\..\\nas.test\\share\\project\\a.md",
          })
          .pipe(
            Effect.provideService(WorkspaceFileSystem.Realpath, (target) => {
              targets.push(target);
              return Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
            }),
            Effect.exit,
          );

        expect(targets).toEqual(["\\\\?\\UNC\\nas.test\\share\\project\\a.md"]);
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "reads through symlinks that resolve outside the workspace root as read-only",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "specs/design.md", "outside\n");
          yield* writeTextFile(cwd, "inside.md", "inside\n");
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "_files"));

          const result = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: "_files/specs/design.md",
          });
          expect(result).toMatchObject({
            relativePath: "_files/specs/design.md",
            contents: "outside\n",
            readOnly: true,
          });

          const inside = yield* workspaceFileSystem.readFile({ cwd, relativePath: "inside.md" });
          expect(inside.readOnly).toBeUndefined();

          const missing = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: "_files/missing/t3.json",
            allowMissing: true,
          });
          expect(missing.exists).toBe(false);
        }),
    );

    it.effect("drops a multibyte character split by the read limit", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const limit = 1024 * 1024;
        const euro = new TextEncoder().encode("€");
        const bytes = new Uint8Array(limit - 1 + euro.length).fill(0x61);
        bytes.set(euro, limit - 1);
        yield* fileSystem.writeFile(path.join(cwd, "large.txt"), bytes);

        const result = yield* workspaceFileSystem.readFile({ cwd, relativePath: "large.txt" });

        expect(result.truncated).toBe(true);
        expect(result.byteLength).toBe(bytes.length);
        expect(result.contents).toBe("a".repeat(limit - 1));
      }),
    );

    it.effect.each([
      { name: "a NUL byte", bytes: [0x61, 0, 0x62] },
      { name: "invalid UTF-8", bytes: [0x63, 0x61, 0x66, 0xe9] },
    ])("rejects files with $name as text and copies them as base64", ({ bytes }) =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const absolutePath = path.join(cwd, "asset.bin");
        yield* fileSystem.writeFile(absolutePath, Uint8Array.from(bytes));

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "asset.bin" })
          .pipe(Effect.flip);
        const resolvedPath = yield* fileSystem.realPath(absolutePath);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceBinaryFileError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "asset.bin",
          resolvedPath,
        });
        expect("cause" in error).toBe(false);
        expect("contents" in error).toBe(false);

        const { contents } = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "asset.bin",
          encoding: "base64",
        });
        yield* writeTextFile(cwd, "copy.bin", "\uFEFFold");
        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "copy.bin",
          contents,
          encoding: "base64",
        });
        const copy = yield* fileSystem.readFile(path.join(cwd, "copy.bin"));
        expect(Array.from(copy)).toEqual(bytes);
      }),
    );
  });

  describe("statEntry", () => {
    it.effect("describes files and directories relative to the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/index.ts", "export const answer = 42;\n");
        const nodeStat = NodeFS.statSync(path.join(cwd, "src/index.ts"));

        const file = yield* workspaceFileSystem.statEntry({ cwd, relativePath: "src/index.ts" });
        const directory = yield* workspaceFileSystem.statEntry({ cwd, relativePath: "src" });

        expect(file).toEqual({
          relativePath: "src/index.ts",
          kind: "file",
          symlink: false,
          size: 26,
          mtimeMs: nodeStat.mtimeMs,
          birthtimeMs: nodeStat.birthtimeMs,
          version: expect.any(String),
        });
        expect(directory).toMatchObject({ relativePath: "src", kind: "directory", symlink: false });
      }),
    );

    it.effect.skipIf(!symlinksSupported)("describes a symlink by what it points at", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "docs/guide.md", "# Guide\n");
        yield* fileSystem.symlink(path.join(cwd, "docs"), path.join(cwd, "linked-docs"));

        const result = yield* workspaceFileSystem.statEntry({
          cwd,
          relativePath: "linked-docs",
        });

        expect(result).toMatchObject({
          relativePath: "linked-docs",
          kind: "directory",
          symlink: true,
        });
        expect(result).not.toHaveProperty("readOnly");
      }),
    );

    it.effect("fails with a not-found error for a missing path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;

        const error = yield* workspaceFileSystem
          .statEntry({ cwd, relativePath: "missing.txt" })
          .pipe(Effect.flip);
        const underGoneRoot = yield* workspaceFileSystem
          .statEntry({ cwd: path.join(cwd, "gone"), relativePath: "missing.txt" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFoundError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "missing.txt",
          resolvedPath: path.join(cwd, "missing.txt"),
        });
        expect(underGoneRoot).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFoundError);
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "describes what a symlink out of the root leads to as read-only, and one it will not follow as itself",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          const config = yield* ServerConfig.ServerConfig;
          yield* writeTextFile(outsideDir, "tree/secret.txt", "outside\n");
          yield* writeTextFile(config.secretsDir, "example.bin", "example\n");
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "ext"));
          yield* fileSystem.symlink(
            path.join(outsideDir, "tree/secret.txt"),
            path.join(cwd, "ext.txt"),
          );
          yield* fileSystem.symlink(path.join(outsideDir, "gone"), path.join(cwd, "dangling"));
          yield* fileSystem.symlink(
            path.join(config.secretsDir, "example.bin"),
            path.join(cwd, "internal"),
          );

          for (const expected of [
            { relativePath: "ext", kind: "directory", symlink: true },
            { relativePath: "ext/tree", kind: "directory", symlink: false },
            { relativePath: "ext/tree/secret.txt", kind: "file", symlink: false, size: 8 },
            { relativePath: "ext.txt", kind: "file", symlink: true, size: 8 },
          ]) {
            expect(
              yield* workspaceFileSystem.statEntry({ cwd, relativePath: expected.relativePath }),
            ).toMatchObject({ ...expected, readOnly: true });
          }
          const dangling = yield* workspaceFileSystem.statEntry({ cwd, relativePath: "dangling" });
          const internal = yield* workspaceFileSystem.statEntry({ cwd, relativePath: "internal" });
          const underDangling = yield* workspaceFileSystem
            .statEntry({ cwd, relativePath: "dangling/child" })
            .pipe(Effect.flip);
          const missingThrough = yield* workspaceFileSystem
            .statEntry({ cwd, relativePath: "ext/missing.txt" })
            .pipe(Effect.flip);

          for (const [entry, relativePath] of [
            [dangling, "dangling"],
            [internal, "internal"],
          ] as const) {
            expect(entry).toMatchObject({ relativePath, kind: "other", symlink: true });
          }
          expect(underDangling).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFoundError);
          expect(missingThrough).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFoundError);
        }),
    );

    it.effect("describes the workspace root however its path spells it", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;

        for (const relativePath of ["", ".", "./", "src/.."]) {
          expect(yield* workspaceFileSystem.statEntry({ cwd, relativePath })).toMatchObject({
            relativePath: "",
            kind: "directory",
            symlink: false,
          });
        }
      }),
    );
  });

  describe("createDirectory", () => {
    it.effect("creates a directory and its missing parents, and accepts one that exists", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;

        const created = yield* workspaceFileSystem.createDirectory({
          cwd,
          relativePath: "src/components/ui",
        });
        const again = yield* workspaceFileSystem.createDirectory({ cwd, relativePath: "src" });

        expect(created).toEqual({ relativePath: "src/components/ui" });
        expect(again).toEqual({ relativePath: "src" });
        expect(NodeFS.statSync(path.join(cwd, "src/components/ui")).isDirectory()).toBe(true);
      }),
    );

    it.effect("refuses a path a file already holds", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "README.md", "# Readme\n");

        const error = yield* workspaceFileSystem
          .createDirectory({ cwd, relativePath: "README.md" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathExistsError);
      }),
    );

    it.effect("rejects directories outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;

        const error = yield* workspaceFileSystem
          .createDirectory({ cwd, relativePath: "../escape" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        expect(NodeFS.existsSync(path.resolve(cwd, "..", "escape"))).toBe(false);
      }),
    );
  });

  describe("deleteEntry", () => {
    it.effect("deletes files, empty directories, and whole trees when asked", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "notes.md", "# Notes\n");
        yield* writeTextFile(cwd, "src/components/button.tsx", "export {};\n");
        yield* fileSystem.makeDirectory(path.join(cwd, "empty"));

        const file = yield* workspaceFileSystem.deleteEntry({ cwd, relativePath: "notes.md" });
        const empty = yield* workspaceFileSystem.deleteEntry({ cwd, relativePath: "empty" });
        const tree = yield* workspaceFileSystem.deleteEntry({
          cwd,
          relativePath: "src",
          recursive: true,
        });

        expect([file, empty, tree]).toEqual([
          { relativePath: "notes.md" },
          { relativePath: "empty" },
          { relativePath: "src" },
        ]);
        expect(NodeFS.readdirSync(cwd)).toEqual([]);
      }),
    );

    it.effect("refuses a directory that is not empty unless asked to recurse", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/index.ts", "export {};\n");

        const error = yield* workspaceFileSystem
          .deleteEntry({ cwd, relativePath: "src" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceDirectoryNotEmptyError);
        expect(NodeFS.readFileSync(path.join(cwd, "src/index.ts"), "utf8")).toBe("export {};\n");
      }),
    );

    it.effect.skipIf(!symlinksSupported)("deletes a symlink, not what it points at", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "docs/guide.md", "# Guide\n");
        yield* fileSystem.symlink(path.join(cwd, "docs"), path.join(cwd, "linked-docs"));

        yield* workspaceFileSystem.deleteEntry({ cwd, relativePath: "linked-docs" });

        expect(NodeFS.existsSync(path.join(cwd, "linked-docs"))).toBe(false);
        expect(NodeFS.readFileSync(path.join(cwd, "docs/guide.md"), "utf8")).toBe("# Guide\n");
      }),
    );

    it.effect("fails with a not-found error for a missing path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;

        const error = yield* workspaceFileSystem
          .deleteEntry({ cwd, relativePath: "missing.txt" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFoundError);
      }),
    );

    it.effect("rejects the workspace root and paths outside it", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "notes.md", "# Notes\n");

        const root = yield* workspaceFileSystem
          .deleteEntry({ cwd, relativePath: "." })
          .pipe(Effect.flip);
        const outside = yield* workspaceFileSystem
          .deleteEntry({ cwd, relativePath: "../" })
          .pipe(Effect.flip);

        expect(root).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        expect(outside).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        expect(NodeFS.readdirSync(cwd)).toEqual(["notes.md"]);
      }),
    );
  });

  describe("renameEntry", () => {
    it.effect("moves files and directories, creating missing parents", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "notes.md", "# Notes\n");
        yield* writeTextFile(cwd, "src/index.ts", "export {};\n");

        const file = yield* workspaceFileSystem.renameEntry({
          cwd,
          relativePath: "notes.md",
          newRelativePath: "docs/archive/notes.md",
        });
        const directory = yield* workspaceFileSystem.renameEntry({
          cwd,
          relativePath: "src",
          newRelativePath: "lib",
        });

        expect(file).toEqual({ relativePath: "docs/archive/notes.md" });
        expect(directory).toEqual({ relativePath: "lib" });
        expect(NodeFS.readFileSync(path.join(cwd, "docs/archive/notes.md"), "utf8")).toBe(
          "# Notes\n",
        );
        expect(NodeFS.readFileSync(path.join(cwd, "lib/index.ts"), "utf8")).toBe("export {};\n");
        expect(NodeFS.readdirSync(cwd).toSorted()).toEqual(["docs", "lib"]);
      }),
    );

    it.effect("refuses to replace an entry already at the new path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "draft.md", "# Draft\n");
        yield* writeTextFile(cwd, "final.md", "# Final\n");

        const error = yield* workspaceFileSystem
          .renameEntry({ cwd, relativePath: "draft.md", newRelativePath: "final.md" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathExistsError);
        expect(error).toMatchObject({ relativePath: "final.md" });
        expect(NodeFS.readFileSync(path.join(cwd, "draft.md"), "utf8")).toBe("# Draft\n");
        expect(NodeFS.readFileSync(path.join(cwd, "final.md"), "utf8")).toBe("# Final\n");
      }),
    );

    it.effect("renames an entry to another case of its own name", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "readme.md", "# Readme\n");

        yield* workspaceFileSystem.renameEntry({
          cwd,
          relativePath: "readme.md",
          newRelativePath: "README.md",
        });

        expect(NodeFS.readdirSync(cwd)).toEqual(["README.md"]);
      }),
    );

    it.effect("fails with a not-found error for a missing source", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;

        const error = yield* workspaceFileSystem
          .renameEntry({ cwd, relativePath: "missing.md", newRelativePath: "found.md" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFoundError);
      }),
    );

    it.effect("rejects a new path outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "notes.md", "# Notes\n");

        const error = yield* workspaceFileSystem
          .renameEntry({ cwd, relativePath: "notes.md", newRelativePath: "../notes.md" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        expect(NodeFS.readdirSync(cwd)).toEqual(["notes.md"]);
      }),
    );
  });

  describe("mutations through symlinks", () => {
    // `ext` inside the workspace points at a directory outside it.
    const makeEscapingLink = Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* makeTempDir;
      const outside = yield* makeTempDir;
      yield* writeTextFile(outside, "tree/file.txt", "outside\n");
      yield* writeTextFile(cwd, "inside.txt", "inside\n");
      yield* fileSystem.symlink(outside, path.join(cwd, "ext"));
      return { cwd, outside };
    });

    it.effect.skipIf(!symlinksSupported)(
      "refuse to act outside the root through a symlinked directory",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const { cwd, outside } = yield* makeEscapingLink;

          const errors = yield* Effect.forEach(
            [
              workspaceFileSystem.deleteEntry({ cwd, relativePath: "ext/tree", recursive: true }),
              workspaceFileSystem.renameEntry({
                cwd,
                relativePath: "ext/tree/file.txt",
                newRelativePath: "pulled-in.txt",
              }),
              workspaceFileSystem.renameEntry({
                cwd,
                relativePath: "inside.txt",
                newRelativePath: "ext/pushed-out.txt",
              }),
              workspaceFileSystem.createDirectory({ cwd, relativePath: "ext/made/deeper" }),
              workspaceFileSystem.writeFile({
                cwd,
                relativePath: "ext/new/written.txt",
                contents: "x",
              }),
            ],
            Effect.flip,
          );

          for (const error of errors) {
            expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          }
          expect(NodeFS.readdirSync(outside)).toEqual(["tree"]);
          expect(NodeFS.readFileSync(path.join(outside, "tree/file.txt"), "utf8")).toBe(
            "outside\n",
          );
          expect(NodeFS.readFileSync(path.join(cwd, "inside.txt"), "utf8")).toBe("inside\n");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "write through a symlinked file only when it resolves inside the root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { cwd, outside } = yield* makeEscapingLink;
          yield* fileSystem.symlink(path.join(cwd, "inside.txt"), path.join(cwd, "in-link.txt"));
          yield* fileSystem.symlink(
            path.join(outside, "tree/file.txt"),
            path.join(cwd, "out-link.txt"),
          );

          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "in-link.txt",
            contents: "through\n",
          });
          const escaped = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath: "out-link.txt", contents: "x" })
            .pipe(Effect.flip);

          expect(NodeFS.readFileSync(path.join(cwd, "inside.txt"), "utf8")).toBe("through\n");
          expect(escaped).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          expect(NodeFS.readFileSync(path.join(outside, "tree/file.txt"), "utf8")).toBe(
            "outside\n",
          );
        }),
    );

    // Windows has no O_NOFOLLOW.
    it.effect.skipIf(!symlinksSupported || HostProcess.Platform.defaultValue() === "win32")(
      "refuse to write through a dangling symlink",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { cwd, outside } = yield* makeEscapingLink;
          yield* fileSystem.symlink(path.join(outside, "made.txt"), path.join(cwd, "dangling.txt"));

          yield* fileSystem.symlink(path.join(outside, "made"), path.join(cwd, "dangling"));

          const error = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath: "dangling.txt", contents: "x" })
            .pipe(Effect.flip);
          const viaAncestor = yield* workspaceFileSystem
            .createDirectory({ cwd, relativePath: "dangling/made" })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileSystemOperationError);
          expect(viaAncestor).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileSystemOperationError);
          expect(NodeFS.existsSync(path.join(outside, "made.txt"))).toBe(false);
          expect(NodeFS.existsSync(path.join(outside, "made"))).toBe(false);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "delete or move a symlink that points outside, not its target",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const { cwd, outside } = yield* makeEscapingLink;

          yield* workspaceFileSystem.renameEntry({
            cwd,
            relativePath: "ext",
            newRelativePath: "links/ext",
          });
          yield* workspaceFileSystem.deleteEntry({ cwd, relativePath: "links/ext" });

          expect(NodeFS.readdirSync(path.join(cwd, "links"))).toEqual([]);
          expect(NodeFS.readFileSync(path.join(outside, "tree/file.txt"), "utf8")).toBe(
            "outside\n",
          );
        }),
    );
  });

  describe("mutation guards", () => {
    it.effect("refuse to act outside a known workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: UNKNOWN_WORKSPACE_PREFIX,
        });
        yield* writeTextFile(cwd, "notes.md", "# Notes\n");

        const errors = yield* Effect.forEach(
          [
            workspaceFileSystem.createDirectory({ cwd, relativePath: "docs" }),
            workspaceFileSystem.deleteEntry({ cwd, relativePath: "notes.md" }),
            workspaceFileSystem.renameEntry({
              cwd,
              relativePath: "notes.md",
              newRelativePath: "moved.md",
            }),
          ],
          Effect.flip,
        );

        for (const error of errors) {
          expect(error).toBeInstanceOf(KnownWorkspaces.UnknownWorkspaceError);
        }
        expect(yield* fileSystem.readDirectory(cwd)).toEqual(["notes.md"]);
      }),
    );

    it.effect("refuse to create inside git's own folders", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, ".git/config", "[core]\n");
        yield* writeTextFile(cwd, "pre-commit", "#!/bin/sh\n");

        const errors = yield* Effect.forEach(
          [
            workspaceFileSystem.createDirectory({ cwd, relativePath: ".git/hooks" }),
            workspaceFileSystem.renameEntry({
              cwd,
              relativePath: "pre-commit",
              newRelativePath: ".git/hooks/pre-commit",
            }),
          ],
          Effect.flip,
        );

        for (const error of errors) {
          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
        }
        expect(yield* fileSystem.readDirectory(path.join(cwd, ".git"))).toEqual(["config"]);
        expect(yield* fileSystem.exists(path.join(cwd, "pre-commit"))).toBe(true);
      }),
    );
  });

  describe("writeFile", () => {
    it.effect("rejects writes outside a known workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: UNKNOWN_WORKSPACE_PREFIX,
        });

        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: "plan.md", contents: "# nope\n" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(KnownWorkspaces.UnknownWorkspaceError);
        expect(yield* fileSystem.readDirectory(cwd)).toEqual([]);
      }),
    );

    it.effect("writes files relative to the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const result = yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "plans/effect-rpc.md",
          contents: "# Plan\n",
        });
        const saved = yield* fileSystem
          .readFileString(path.join(cwd, "plans/effect-rpc.md"))
          .pipe(Effect.orDie);

        expect(result).toEqual({
          relativePath: "plans/effect-rpc.md",
          version: (yield* workspaceFileSystem.statEntry({
            cwd,
            relativePath: "plans/effect-rpc.md",
          })).version,
        });
        expect(saved).toBe("# Plan\n");
      }),
    );

    it.effect("writes over the version it was given", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "notes.md", "# Draft\n");
        const read = yield* workspaceFileSystem.readFile({ cwd, relativePath: "notes.md" });

        const result = yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "notes.md",
          contents: "# Final\n",
          ...(read.version !== undefined ? { expectedVersion: read.version } : {}),
        });

        expect(NodeFS.readFileSync(path.join(cwd, "notes.md"), "utf8")).toBe("# Final\n");
        expect(result.version).toBe(
          (yield* workspaceFileSystem.statEntry({ cwd, relativePath: "notes.md" })).version,
        );
        expect(result.version).not.toBe(read.version);
      }),
    );

    it.effect("refuses to overwrite a file changed since the version it was given", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const absolutePath = path.join(cwd, "notes.md");
        yield* writeTextFile(cwd, "notes.md", "# Draft\n");
        const read = yield* workspaceFileSystem.readFile({ cwd, relativePath: "notes.md" });
        // An agent's edit of the same size, given an mtime that differs
        // whatever the clock resolution.
        NodeFS.writeFileSync(absolutePath, "# Agent\n");
        const agentMtimeSeconds = Math.floor(NodeFS.statSync(absolutePath).mtimeMs / 1000) + 5;
        NodeFS.utimesSync(absolutePath, agentMtimeSeconds, agentMtimeSeconds);
        const agentVersion = (yield* workspaceFileSystem.statEntry({
          cwd,
          relativePath: "notes.md",
        })).version;

        const error = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "notes.md",
            contents: "# Human edit\n",
            ...(read.version !== undefined ? { expectedVersion: read.version } : {}),
          })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileVersionConflictError);
        expect(error).toMatchObject({
          relativePath: "notes.md",
          expectedVersion: read.version,
          actualVersion: agentVersion,
        });
        expect(NodeFS.readFileSync(absolutePath, "utf8")).toBe("# Agent\n");
      }),
    );

    it.effect("refuses to overwrite a change made in the same tick of a coarse clock", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const absolutePath = path.join(cwd, "notes.md");
        yield* writeTextFile(cwd, "notes.md", "# Draft\n");
        // A filesystem that keeps whole seconds gives both writes one mtime.
        const tick = Math.floor(NodeFS.statSync(absolutePath).mtimeMs / 1000);
        NodeFS.utimesSync(absolutePath, tick, tick);
        const read = yield* workspaceFileSystem.readFile({ cwd, relativePath: "notes.md" });
        NodeFS.writeFileSync(absolutePath, "# Agent edit\n");
        NodeFS.utimesSync(absolutePath, tick, tick);

        const error = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "notes.md",
            contents: "# Human edit\n",
            ...(read.version !== undefined ? { expectedVersion: read.version } : {}),
          })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileVersionConflictError);
        expect(NodeFS.readFileSync(absolutePath, "utf8")).toBe("# Agent edit\n");
      }),
    );

    it.effect("treats a file deleted since the version it was given as changed", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const absolutePath = path.join(cwd, "notes.md");
        yield* writeTextFile(cwd, "notes.md", "# Draft\n");
        const read = yield* workspaceFileSystem.readFile({ cwd, relativePath: "notes.md" });
        NodeFS.rmSync(absolutePath);

        const error = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "notes.md",
            contents: "# Human edit\n",
            ...(read.version !== undefined ? { expectedVersion: read.version } : {}),
          })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileVersionConflictError);
        expect("actualVersion" in error).toBe(false);
        expect(NodeFS.existsSync(absolutePath)).toBe(false);
      }),
    );

    it.effect("refuses a directory as not a file, with or without a version", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* workspaceFileSystem.createDirectory({ cwd, relativePath: "docs" });
        const { version } = yield* workspaceFileSystem.statEntry({ cwd, relativePath: "docs" });

        for (const expectedVersion of [undefined, version]) {
          const error = yield* workspaceFileSystem
            .writeFile({
              cwd,
              relativePath: "docs",
              contents: "# Docs\n",
              ...(expectedVersion !== undefined ? { expectedVersion } : {}),
            })
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFileError);
        }
      }),
    );

    it.effect("rejects writes by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: absolutePath, contents: "# Edited\n" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
      }),
    );

    it.effect("saves over an existing file without rescanning the workspace", () =>
      Effect.gen(function* () {
        const baseEntries = yield* WorkspaceEntries.WorkspaceEntries;
        let refreshCalls = 0;
        const workspaceFileSystem = yield* WorkspaceFileSystem.make.pipe(
          Effect.provide(layerKnownWorkspacesTest),
          Effect.provideService(
            WorkspaceEntries.WorkspaceEntries,
            WorkspaceEntries.WorkspaceEntries.of({
              ...baseEntries,
              refresh: (cwd, mode) => {
                refreshCalls += 1;
                return baseEntries.refresh(cwd, mode);
              },
            }),
          ),
        );
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/main.ts", "export {};\n");

        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "src/main.ts",
          contents: "export const edited = true;\n",
        });

        expect(yield* fileSystem.readFileString(path.join(cwd, "src/main.ts"))).toBe(
          "export const edited = true;\n",
        );

        yield* writeTextFile(cwd, "report.txt", "ordinary file");
        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(cwd, relativePath, "whitespace file");
          const written = yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath,
            contents: "edited",
          });
          expect(yield* fileSystem.readFileString(path.join(cwd, "report.txt"))).toBe(
            "ordinary file",
          );
          expect(yield* fileSystem.readFileString(path.join(cwd, relativePath))).toBe("edited");
          expect(written.relativePath).toBe(relativePath);
        }
        expect(refreshCalls).toBe(0);
      }),
    );

    it.effect("replaces only the text that a save was made from", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const file = path.join(cwd, "notes.md");
        const save = (contents: string, madeFrom: string, relativePath = "notes.md") =>
          workspaceFileSystem.writeFile({
            cwd,
            relativePath,
            contents,
            ifRevisions: [fileContentRevision(madeFrom)],
          });

        yield* writeTextFile(cwd, "notes.md", "\uFEFFone\n");
        const read = yield* workspaceFileSystem.readFile({ cwd, relativePath: "notes.md" });
        yield* save("two\n", read.contents);
        expect(yield* fileSystem.readFileString(file)).toBe("two\n");

        yield* writeTextFile(cwd, "notes.md", "from an agent\n");
        const changed = yield* Effect.flip(save("three\n", "two\n"));
        expect(changed._tag).toBe("WorkspaceFileChangedError");
        expect(yield* fileSystem.readFileString(file)).toBe("from an agent\n");

        // Somebody else, or a save whose answer got lost, already wrote this text.
        yield* save("from an agent\n", "two\n");

        // Two clients save at once, both from the text on disk.
        const saves = yield* Effect.forEach(
          ["a\n", "b\n"],
          (contents) => Effect.exit(save(contents, "from an agent\n")),
          { concurrency: "unbounded" },
        );
        expect(saves.filter(Exit.isSuccess)).toHaveLength(1);
        expect(yield* fileSystem.readFileString(file)).toBe(
          Exit.isSuccess(saves[0]!) ? "a\n" : "b\n",
        );

        // The same through two hard links, which are one file under two paths.
        yield* writeTextFile(cwd, "notes.md", "shared\n");
        yield* fileSystem.link(file, path.join(cwd, "linked.md"));
        const linkedSaves = yield* Effect.all(
          [Effect.exit(save("a\n", "shared\n")), Effect.exit(save("b\n", "shared\n", "linked.md"))],
          { concurrency: "unbounded" },
        );
        expect(linkedSaves.filter(Exit.isSuccess)).toHaveLength(1);
        expect(yield* fileSystem.readFileString(file)).toBe(
          Exit.isSuccess(linkedSaves[0]) ? "a\n" : "b\n",
        );

        // The editor opens at most 1 MiB, but a file can grow over that while somebody types.
        const large = "x".repeat(1024 * 1024 + 1);
        yield* writeTextFile(cwd, "notes.md", large);
        yield* save(`${large}y`, large);
        expect(yield* fileSystem.readFileString(file)).toBe(`${large}y`);

        // A deleted file reads as empty, which is not the same as an empty file.
        yield* fileSystem.remove(file);
        const deleted = yield* Effect.flip(save("three\n", ""));
        expect(deleted._tag).toBe("WorkspaceFileChangedError");
        expect(yield* fileSystem.exists(file)).toBe(false);
      }),
    );

    // A file size limit makes the kernel stop a write partway, as a full disk does.
    it.effect.runIf(HostProcess.Platform.defaultValue() === "linux")(
      "keeps the old text when a save fails partway, and lets the next save through",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const before = "// old line\n".repeat(250);
          const after = "// new line\n".repeat(550);
          const file = path.join(cwd, "a.ts");
          // Unlike readFileString, this keeps the BOM.
          const readText = Effect.map(fileSystem.readFile(file), (bytes) =>
            Buffer.from(bytes).toString("utf8"),
          );
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const limitFileSize = (soft: string) =>
            spawner
              .exitCode(ChildProcess.make("prlimit", [`--pid=${process.pid}`, `--fsize=${soft}:`]))
              .pipe(Effect.orDie);

          // An autosave names the text it replaces; "Save" over a changed file names none.
          for (const ifRevisions of [[fileContentRevision(before)], undefined]) {
            yield* writeTextFile(cwd, "a.ts", `\uFEFF${before}`);
            const save = workspaceFileSystem.writeFile({
              cwd,
              relativePath: "a.ts",
              contents: after,
              ...(ifRevisions && { ifRevisions }),
            });
            const failed = yield* Effect.acquireUseRelease(
              limitFileSize("4096"),
              () => Effect.flip(save),
              () => limitFileSize("unlimited"),
            );
            expect(failed).toMatchObject({ operation: "write-file", cause: { code: "EFBIG" } });
            expect.soft(yield* readText).toBe(`\uFEFF${before}`);

            expect.soft(Exit.isSuccess(yield* Effect.exit(save))).toBe(true);
            expect.soft(yield* readText).toBe(`\uFEFF${after}`);
          }
        }),
    );

    it.effect("lets a client leave while the disk hangs, and keeps the next save waiting", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "notes.md", "one\n");
        yield* writeTextFile(cwd, "other.md", "one\n");
        const save = (relativePath: string, contents: string) =>
          workspaceFileSystem.writeFile({
            cwd,
            relativePath,
            contents,
            ifRevisions: [fileContentRevision("one\n")],
          });

        // The service writes through node:fs/promises, whose ESM exports follow this object.
        const fsPromises: {
          writeFile: (target: string, contents: string, ...rest: Array<never>) => Promise<void>;
        } = NodeModule.createRequire(import.meta.url)("node:fs/promises");
        const { writeFile } = fsPromises;
        const writes: string[] = [];
        const started = Promise.withResolvers<void>();
        const disk = Promise.withResolvers<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            fsPromises.writeFile = async (target, contents, ...rest) => {
              writes.push(contents);
              if (contents === "first\n") {
                started.resolve();
                await disk.promise;
              }
              await writeFile(target, contents, ...rest);
            };
            NodeModule.syncBuiltinESMExports();
          }),
          () =>
            Effect.sync(() => {
              disk.resolve();
              fsPromises.writeFile = writeFile;
              NodeModule.syncBuiltinESMExports();
            }),
        );

        const first = yield* Effect.forkChild(save("notes.md", "first\n"));
        yield* Effect.promise(() => started.promise);
        yield* Fiber.interrupt(first);
        const next = yield* Effect.forkChild(Effect.flip(save("notes.md", "next\n")));
        // Two whole saves of another file take longer than the way to the disk that `next` has.
        yield* save("other.md", "two\n");
        yield* save("other.md", "two\n");
        expect(writes).toEqual(["first\n", "two\n", "two\n"]);

        disk.resolve();
        expect((yield* Fiber.join(next))._tag).toBe("WorkspaceFileChangedError");
        expect(yield* fileSystem.readFileString(path.join(cwd, "notes.md"))).toBe("first\n");
      }),
    );

    it.effect("rejects writes outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;

        for (const relativePath of ["../escape.md", "../escape.md ", " folder/../../escape.md"]) {
          const error = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath, contents: "# nope\n" })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        }

        const escapedPath = path.resolve(cwd, "..", "escape.md");
        const escapedStat = yield* fileSystem
          .stat(escapedPath)
          .pipe(Effect.orElseSucceed(() => null));
        expect(escapedStat).toBeNull();
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects writes through symlinks that resolve outside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "existing.md", "outside\n");
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "linked-dir"));
          yield* fileSystem.symlink(
            path.join(outsideDir, "existing.md"),
            path.join(cwd, "linked-file.md"),
          );
          yield* fileSystem.symlink(
            path.join(outsideDir, "missing.md"),
            path.join(cwd, "dangling.md"),
          );

          for (const relativePath of [
            "linked-dir/new.md",
            "linked-dir/nested/new.md",
            "linked-file.md",
          ]) {
            const error = yield* workspaceFileSystem
              .writeFile({ cwd, relativePath, contents: "# nope\n" })
              .pipe(Effect.flip);
            expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          }
          const danglingError = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath: "dangling.md", contents: "# nope\n" })
            .pipe(Effect.flip);
          expect(danglingError).toBeInstanceOf(
            WorkspaceFileSystem.WorkspaceFileSystemOperationError,
          );
          expect(danglingError).toMatchObject({ operation: "realpath-target" });

          expect((yield* fileSystem.readDirectory(outsideDir)).toSorted()).toEqual(["existing.md"]);
          expect(yield* fileSystem.readFileString(path.join(outsideDir, "existing.md"))).toBe(
            "outside\n",
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "writes through symlinks that stay inside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parentDir = yield* makeTempDir;
          const cwd = path.join(parentDir, "workspace");
          const cwdAlias = path.join(parentDir, "workspace-alias");
          yield* writeTextFile(cwd, "docs/README.md", "old\n");
          yield* fileSystem.symlink(path.join(cwd, "docs"), path.join(cwd, "docs-alias"));
          yield* fileSystem.symlink("docs/README.md", path.join(cwd, "README.md"));
          yield* fileSystem.symlink(cwd, cwdAlias);

          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "docs-alias/plans/plan.md",
            contents: "# Plan\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "README.md",
            contents: "new\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd: cwdAlias,
            relativePath: "notes.md",
            contents: "notes\n",
          });
          // `..` after a link in cwd is resolved by name, as for the relative path.
          yield* fileSystem.symlink(path.join(cwd, "docs/plans"), path.join(cwd, "plans-alias"));
          yield* workspaceFileSystem.writeFile({
            cwd: `${path.join(cwd, "plans-alias")}${path.sep}..`,
            relativePath: "dotdot.md",
            contents: "dotdot\n",
          });

          expect(yield* fileSystem.readFileString(path.join(cwd, "docs/plans/plan.md"))).toBe(
            "# Plan\n",
          );
          expect(yield* fileSystem.readFileString(path.join(cwd, "docs/README.md"))).toBe("new\n");
          expect(yield* fileSystem.readLink(path.join(cwd, "README.md"))).toBe("docs/README.md");
          expect(yield* fileSystem.readFileString(path.join(cwd, "notes.md"))).toBe("notes\n");
          expect(yield* fileSystem.readFileString(path.join(cwd, "dotdot.md"))).toBe("dotdot\n");
        }),
    );

    it.effect("refuses writes into git's own folders", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, ".git/config", "[core]\n");
        yield* writeTextFile(cwd, ".bare/HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(cwd, ".bare/objects/info/packs");
        yield* writeTextFile(cwd, ".bare/refs/heads/main");
        yield* writeTextFile(cwd, ".bare/hooks/pre-push.sample");
        // Only a linked worktree's `.git` file ends the upward check, not any `.git` folder.
        yield* fileSystem.makeDirectory(path.join(cwd, ".bare/hooks/.git"));
        yield* writeTextFile(cwd, ".bare/worktrees/main/HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(cwd, ".bare/worktrees/main/commondir", "../..\n");
        if (symlinksSupported) yield* fileSystem.symlink(".git", path.join(cwd, "docs"));

        for (const [folder, relativePath] of [
          [cwd, ".git/config"],
          [cwd, ".git/hooks/pre-commit"],
          [cwd, "sub/.git"],
          [cwd, ".GIT/config"],
          [cwd, ".gıt/config"],
          [cwd, ".git. /config"],
          [cwd, ".git::$INDEX_ALLOCATION/config"],
          [cwd, "GIT~1/config"],
          [path.join(cwd, ".git"), "config"],
          [cwd, ".bare/config"],
          [path.join(cwd, ".bare"), "hooks/post-checkout"],
          [path.join(cwd, ".bare/hooks"), "post-checkout"],
          [path.join(cwd, ".bare/worktrees/main"), "commondir"],
          ...(symlinksSupported ? [[cwd, "docs/config"] as const] : []),
        ] as const) {
          const error = yield* workspaceFileSystem
            .writeFile({ cwd: folder, relativePath, contents: "[core]\n\tfsmonitor = x\n" })
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
        }

        expect(yield* fileSystem.readFileString(path.join(cwd, ".git/config"))).toBe("[core]\n");
        expect(yield* fileSystem.exists(path.join(cwd, ".bare/config"))).toBe(false);
        expect((yield* fileSystem.readDirectory(path.join(cwd, ".bare/hooks"))).toSorted()).toEqual(
          [".git", "pre-push.sample"],
        );
        expect(yield* fileSystem.exists(path.join(cwd, "sub"))).toBe(false);
        expect(
          yield* fileSystem.readFileString(path.join(cwd, ".bare/worktrees/main/commondir")),
        ).toBe("../..\n");
      }),
    );

    it.effect("writes files that sit beside git's folders", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parentDir = yield* makeTempDir;
        const bare = path.join(parentDir, "repo.git");
        yield* writeTextFile(bare, "HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(bare, "objects/info/packs");
        yield* writeTextFile(bare, "refs/heads/main");
        yield* writeTextFile(bare, "main/.git", `gitdir: ${path.join(bare, "worktrees/main")}\n`);

        for (const [cwd, relativePath] of [
          [path.join(bare, "main"), ".gitignore"],
          [path.join(bare, "main"), ".gitattributes"],
          [path.join(bare, "main"), ".github/workflows/ci.yml"],
          [path.join(bare, "main"), "vendor/lib.git/README.md"],
          [path.join(bare, "main/.github"), "CODEOWNERS"],
          [bare, "main/plan.md"],
        ] as const) {
          yield* workspaceFileSystem.writeFile({ cwd, relativePath, contents: "ok\n" });
          expect(yield* fileSystem.readFileString(path.join(cwd, relativePath))).toBe("ok\n");
        }
      }),
    );
  });
});
