import { assert, it, describe } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";
import type * as VcsWorkflow from "./VcsWorkflow.ts";

const processOutput = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const normalizeGitArgs = (args: ReadonlyArray<string>): ReadonlyArray<string> =>
  args[0] === "-C" && args.length >= 2 ? args.slice(2) : args;

const DETECT_COMMAND = "rev-parse --is-inside-work-tree --show-toplevel --git-common-dir";

describe("VcsDriverRegistry", () => {
  const makeDiskBackedLayer = (
    rootDir: string,
    calls: string[],
    // Pult: run before each answer, once the probe has read the disk.
    beforeAnswer: Effect.Effect<void> = Effect.void,
  ) =>
    VcsDriverRegistry.layer.pipe(
      Layer.provide(
        Layer.effect(
          VcsProcess.VcsProcess,
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            return VcsProcess.VcsProcess.of({
              run: (input) =>
                Effect.gen(function* () {
                  const command = normalizeGitArgs(input.args).join(" ");
                  calls.push(command);
                  let repoDir: string | null = input.cwd;
                  while (repoDir !== null && !(yield* fs.exists(path.join(repoDir, ".git")))) {
                    repoDir = repoDir === rootDir ? null : path.dirname(repoDir);
                  }
                  yield* beforeAnswer;
                  if (repoDir === null) {
                    return {
                      ...processOutput(""),
                      exitCode: ChildProcessSpawner.ExitCode(128),
                      stderr: "fatal: not a git repository",
                    };
                  }
                  if (command === DETECT_COMMAND) {
                    return processOutput(
                      `true\n${repoDir}\n${path.relative(input.cwd, path.join(repoDir, ".git"))}\n`,
                    );
                  }
                  return processOutput("");
                }).pipe(Effect.orDie),
            });
          }),
        ),
      ),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

  // Pult: the nearest of a registered kind's marker and `.git` decides (`vcs-detection-nearest`,
  // `vcs-driver-seam`).
  const MARKER = ".test-checkout";
  /** A kind's driver, its one call the root of the nearest folder upward holding the marker. */
  const markerDriver = (fs: FileSystem.FileSystem, path: Path.Path) => {
    const detectRepository: VcsDriver.VcsDriver["Service"]["detectRepository"] = Effect.fn(
      "markerDriver.detectRepository",
    )(function* (cwd) {
      let folder = path.resolve(cwd);
      while (!(yield* fs.exists(path.join(folder, MARKER)).pipe(Effect.orDie))) {
        const parent = path.dirname(folder);
        if (parent === folder) return null;
        folder = parent;
      }
      return {
        kind: "monore",
        rootPath: folder,
        metadataPath: path.join(folder, MARKER),
        freshness: {
          source: "live-local",
          observedAt: yield* DateTime.now,
          expiresAt: Option.none(),
        },
      };
    });
    return { detectRepository } as VcsDriver.VcsDriver["Service"];
  };

  it.effect("detects a registered kind's checkout, the nearest of its marker and .git", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-registry-" }),
      );
      const monoreInGit = path.join(rootDir, "repo", "checkout");
      const gitInMonore = path.join(rootDir, "checkout", "repo");
      const both = path.join(rootDir, "both");
      yield* fs.makeDirectory(path.join(rootDir, "repo", ".git"), { recursive: true });
      yield* fs.makeDirectory(path.join(monoreInGit, "sub"), { recursive: true });
      yield* fs.writeFileString(path.join(monoreInGit, MARKER), "");
      yield* fs.makeDirectory(path.join(gitInMonore, ".git"), { recursive: true });
      yield* fs.writeFileString(path.join(rootDir, "checkout", MARKER), "");
      yield* fs.makeDirectory(path.join(both, ".git"), { recursive: true });
      yield* fs.writeFileString(path.join(both, MARKER), "");
      const calls: string[] = [];
      const probed = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      let beforeAnswer: Effect.Effect<void> = Effect.void;
      // Detection calls none of the kind's routed calls.
      const workflow = {} as VcsWorkflow.VcsWorkflow;
      const registration = {
        kind: "monore",
        marker: MARKER,
        driver: markerDriver(fs, path),
        workflow,
      } as const;
      const kindAt = (registry: VcsDriverRegistry.VcsDriverRegistry["Service"], cwd: string) =>
        Effect.map(registry.detect({ cwd }), (detected) => ({
          kind: detected?.kind,
          root: detected?.repository.rootPath,
          routed: detected?.workflow === workflow,
        }));

      yield* Effect.gen(function* () {
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        // Unregistered, a checkout is the repository around it, or none.
        assert.deepEqual(yield* kindAt(registry, path.join(monoreInGit, "sub")), {
          kind: "git",
          root: path.join(rootDir, "repo"),
          routed: false,
        });
        assert.equal(yield* registry.detect({ cwd: path.join(rootDir, "checkout") }), null);

        // A detection git is still answering as the kind registers is not kept either.
        beforeAnswer = Deferred.succeed(probed, undefined).pipe(
          Effect.andThen(Deferred.await(answer)),
        );
        const inFlight = yield* Effect.forkChild(registry.detect({ cwd: monoreInGit }));
        yield* Deferred.await(probed);
        const registered = yield* Scope.make();
        yield* registry.register(registration).pipe(Scope.provide(registered));
        yield* Deferred.succeed(answer, undefined);
        yield* Fiber.join(inFlight);
        assert.deepEqual(yield* kindAt(registry, monoreInGit), {
          kind: "monore",
          root: monoreInGit,
          routed: true,
        });

        calls.length = 0;
        assert.deepEqual(yield* kindAt(registry, path.join(monoreInGit, "sub")), {
          kind: "monore",
          root: monoreInGit,
          routed: true,
        });
        assert.equal(calls.length, 0, "a registered kind's checkout is detected without a process");
        assert.deepEqual(yield* kindAt(registry, gitInMonore), {
          kind: "git",
          root: gitInMonore,
          routed: false,
        });
        const error = yield* registry.detect({ cwd: both }).pipe(Effect.flip);
        assert.equal(error._tag, "VcsRepositoryDetectionError");

        const second = yield* Effect.scoped(registry.register(registration)).pipe(Effect.exit);
        assert.isTrue(Exit.hasDies(second), "a second registration of a kind is a defect");

        // The marker gone, the repository around it is found again.
        yield* fs.remove(path.join(monoreInGit, MARKER));
        assert.equal((yield* registry.detect({ cwd: monoreInGit }))?.kind, "git");

        // A folder read as no repository is a checkout as soon as one is made above it.
        const later = path.join(rootDir, "later");
        yield* fs.makeDirectory(path.join(later, "sub"), { recursive: true });
        assert.equal(yield* registry.detect({ cwd: path.join(later, "sub") }), null);
        yield* fs.writeFileString(path.join(later, MARKER), "");
        assert.deepEqual(yield* kindAt(registry, path.join(later, "sub")), {
          kind: "monore",
          root: later,
          routed: true,
        });

        // Its scope closed, the kind is gone, and the checkout is none again.
        assert.equal(
          (yield* registry.detect({ cwd: path.join(rootDir, "checkout") }))?.kind,
          "monore",
        );
        yield* Scope.close(registered, Exit.void);
        assert.equal(yield* registry.detect({ cwd: path.join(rootDir, "checkout") }), null);
        assert.equal(
          (yield* registry.get("monore").pipe(Effect.flip))._tag,
          "VcsUnsupportedOperationError",
        );
      }).pipe(
        Effect.provide(
          makeDiskBackedLayer(
            rootDir,
            calls,
            Effect.suspend(() => beforeAnswer),
          ),
        ),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("reuses a negative lookup until a repository is created in an ancestor", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-registry-" });
      const cwd = path.join(repoDir, "nested", "work");
      yield* fs.makeDirectory(cwd, { recursive: true });
      const calls: string[] = [];

      yield* Effect.gen(function* () {
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        assert.equal(yield* registry.detect({ cwd }), null);
        assert.equal(yield* registry.detect({ cwd }), null);
        assert.equal(calls.filter((call) => call === DETECT_COMMAND).length, 1);

        yield* fs.makeDirectory(path.join(repoDir, ".git"));

        const [preparation, foreground] = yield* Effect.all(
          [
            registry
              .detect({ cwd })
              .pipe(Effect.provideService(VcsProcess.CheckpointPreparation, true)),
            registry.detect({ cwd, requestedKind: "git" }),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(preparation?.repository.rootPath, repoDir);
        assert.equal(foreground?.repository.rootPath, repoDir);
        assert.equal((yield* registry.resolve({ cwd })).repository.rootPath, repoDir);
        assert.equal(calls.filter((call) => call === DETECT_COMMAND).length, 3);
      }).pipe(Effect.provide(makeDiskBackedLayer(repoDir, calls)));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
