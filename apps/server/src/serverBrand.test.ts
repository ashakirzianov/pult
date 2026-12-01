// Pult: what a server built under another brand goes out under, and the names it reads back.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CheckpointRef } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

// As the build bakes it, before any module reads it.
vi.hoisted(() => {
  vi.stubGlobal("__T3CODE_SERVER_BRAND__", {
    name: "Fork",
    slug: "fork",
    checkpointEmail: "noreply@fork.invalid",
  });
});

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as McpOAuth from "./auth/McpOAuth.ts";
import * as ServerConfig from "./config.ts";
import {
  isPullRequestWorktreeLocalBranchName,
  pullRequestWorktreeLocalBranchName,
} from "./git/GitManager.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import { buildCodexInitializeParams, codexAppServerEnvironment } from "./provider/CodexProvider.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";

const layerGit = Layer.mergeAll(GitVcsDriver.layerVcs, GitVcsDriver.layer).pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-brand-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

describe("a server built under another brand", () => {
  it.effect("commits a checkpoint as the brand", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-server-brand-" });
      const git = (args: ReadonlyArray<string>) =>
        driver.execute({ operation: "brand-test", cwd, args });
      yield* git(["init"]);
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/test");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      const { stdout } = yield* git(["log", "-1", "--format=%an <%ae>%n%cn <%ce>", checkpointRef]);
      assert.deepEqual(stdout.trim().split("\n"), [
        "Fork <noreply@fork.invalid>",
        "Fork <noreply@fork.invalid>",
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerGit)),
  );

  it("names a fork's pull request branch under the brand, and reuses one under T3 Code's", () => {
    const branch = (existing: ReadonlyArray<string>) =>
      pullRequestWorktreeLocalBranchName(
        {
          number: 81,
          title: "Fork PR",
          url: "https://github.com/acme/web/pull/81",
          baseBranch: "main",
          headBranch: "feature/x",
          state: "open",
          isCrossRepository: true,
        },
        new Set(existing),
      );
    assert.equal(branch([]), "fork/pr-81/feature/x");
    assert.equal(branch(["fork"]), "fork-pr-81-feature-x");
    assert.equal(branch(["t3code", "t3code-pr-81-feature-x"]), "t3code-pr-81-feature-x");
    for (const name of [
      "fork/pr-81/feature/x",
      "fork-pr-81-feature-x",
      "t3code/pr-81/feature/x",
      "t3code-pr-81-feature-x",
    ])
      assert.isTrue(isPullRequestWorktreeLocalBranchName(name), name);
    assert.isFalse(isPullRequestWorktreeLocalBranchName("other/pr-81/feature/x"));
  });

  it("shows its name at sign-in, and reads a peer link's under either", () => {
    const urls = { issuer: "http://127.0.0.1:1", resource: "http://127.0.0.1:1/mcp" };
    assert.equal(McpOAuth.protectedResourceMetadata(urls).resource_name, "Fork");
    assert.equal(EnvironmentAuth.clientSessionLabel(undefined), "Fork client");
    for (const name of ["Fork · Laptop", "T3 Code · Laptop", "Laptop"])
      assert.equal(PeerLinks.linkedEnvironmentLabel(name), "Laptop");
  });

  it("keeps Codex's client name and originator, which its model list depends on", () => {
    const { name, title } = buildCodexInitializeParams().clientInfo;
    assert.deepEqual({ name, title }, { name: "T3 Code", title: "Fork" });
    assert.equal(codexAppServerEnvironment({}).CODEX_INTERNAL_ORIGINATOR_OVERRIDE, "T3 Code");
  });

  it("bakes the brand a desktop build names into its server", async () => {
    vi.stubEnv("T3CODE_DESKTOP_BRAND", "apps/pult/desktop/src/brand.ts");
    const { default: config } = await import("../vite.config.ts");
    vi.unstubAllEnvs();
    const { define } = config.pack as { readonly define: Record<string, string> };
    assert.include(define.__T3CODE_SERVER_BRAND__, '"checkpointEmail":"noreply@pult.invalid"');
  });
});
