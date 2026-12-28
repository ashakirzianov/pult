// Run with `node --test src/changes/checkouts.test.ts`.
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import type { ReviewDiffPreviewSource } from "@t3tools/contracts/review";

import { checkoutName, checkoutsOf, shownChanges, withoutConflicts } from "./checkouts.ts";

const project = (environmentId: string, id: string, root: string | null) => ({
  environmentId,
  id,
  name: id,
  root,
});
const thread = (
  environmentId: string,
  projectId: string,
  projectRoot: string | null,
  checkoutRoot: string | null,
  branch: string | null = null,
) => ({
  environmentId,
  projectId,
  projectName: projectId,
  projectRoot,
  checkoutRoot,
  branch,
});

const none = () => false;

NodeTest.describe("checkoutsOf", () => {
  NodeTest.test("lists each project's root and each worktree once, across environments", () => {
    const checkouts = checkoutsOf(
      {
        projects: [
          project("a", "pult", "/repos/pult"),
          project("b", "pult", "/repos/pult"),
          project("a", "none", null),
        ],
        threads: [
          thread("a", "pult", "/repos/pult", "/repos/pult"),
          thread("a", "pult", "/repos/pult", "/wt/pult-1/", "fix"),
          thread("a", "pult", "/repos/pult", "/wt/pult-1", "fix"),
          thread("a", "pult", "/repos/pult", "/wt/pult-2", null),
        ],
      },
      none,
    );
    NodeAssert.deepEqual(
      checkouts.map((checkout) => [checkout.environmentId, checkout.root, checkoutName(checkout)]),
      [
        ["a", "/repos/pult", "pult"],
        ["b", "/repos/pult", "pult"],
        ["a", "/wt/pult-1", "pult · fix"],
        ["a", "/wt/pult-2", "pult · pult-2"],
      ],
    );
    // A monore copy records main, as every checkout of its project does: its folder names it.
    const copy = {
      environmentId: "a",
      root: "/wt/pult/copy-3fa9c1d2",
      projectId: "pult",
      projectName: "pult",
      worktree: { branch: "main" },
    };
    NodeAssert.deepEqual(
      [checkoutName(copy), checkoutName(copy, true)],
      ["pult · main", "pult · copy-3fa9c1d2"],
    );
  });

  NodeTest.test("leaves a hidden project's folder out, a Star's", () => {
    const star = "/Users/a/.pult/stars/star";
    const checkouts = checkoutsOf(
      {
        projects: [project("a", "star", star), project("b", "star", star)],
        threads: [thread("a", "star", star, star)],
      },
      (environmentId, projectId) => environmentId === "a" && projectId === "star",
    );
    NodeAssert.deepEqual(
      checkouts.map((checkout) => [checkout.environmentId, checkout.root]),
      [["b", star]],
    );
  });

  NodeTest.test("takes a project's root from its thread when the environment lists none", () => {
    const checkouts = checkoutsOf(
      {
        projects: [],
        threads: [thread("a", "solo", "/repos/solo", "/repos/solo/")],
      },
      none,
    );
    NodeAssert.deepEqual(
      checkouts.map((checkout) => [checkout.root, checkout.worktree]),
      [["/repos/solo", null]],
    );
  });
});

const source = (
  kind: ReviewDiffPreviewSource["kind"],
  paths: ReadonlyArray<string>,
  branch = "fix",
): ReviewDiffPreviewSource => ({
  id: kind,
  kind,
  title: kind,
  baseRef: kind === "branch-range" ? "origin/main" : "HEAD",
  headRef: kind === "branch-range" ? branch : null,
  diff: "",
  diffHash: "hash",
  truncated: false,
  files: paths.map((path) => ({ path, previousPath: null, additions: 1, deletions: 0 })),
});

NodeTest.describe("shownChanges", () => {
  NodeTest.test(
    "shows the working tree while it has uncommitted changes, though the branch repeats them",
    () => {
      const shown = shownChanges("a", "/repo", "/repo", [
        source("branch-range", ["a.ts", "b.ts"]),
        source("working-tree", ["b.ts"]),
      ]);
      NodeAssert.equal(shown?.kind, "working-tree");
      NodeAssert.deepEqual(
        shown?.changes.map((change) => change.path),
        ["b.ts"],
      );
    },
  );

  NodeTest.test("shows the branch's changes once everything is committed", () => {
    const shown = shownChanges("a", "/repo", "/repo", [
      source("working-tree", []),
      source("branch-range", ["a.ts"]),
    ]);
    NodeAssert.equal(shown?.kind, "branch-range");
  });

  NodeTest.test(
    "shows nothing once the base branch is committed, its unpushed commits being no branch's changes",
    () => {
      NodeAssert.equal(
        shownChanges("a", "/repo", "/repo", [
          source("working-tree", []),
          source("branch-range", ["a.ts"], "main"),
        ]),
        undefined,
      );
    },
  );

  NodeTest.test("names each change from its stat when no patch comes with it", () => {
    const shown = shownChanges("a", "/repo", "/repo", [
      {
        ...source("working-tree", []),
        files: [
          { path: "a.ts", previousPath: null, changeType: "new", additions: 3, deletions: 0 },
          { path: "b.ts", previousPath: null, changeType: "deleted", additions: 0, deletions: 2 },
          {
            path: "c.ts",
            previousPath: "old.ts",
            changeType: "rename-pure",
            additions: 0,
            deletions: 0,
          },
        ],
      },
    ]);
    NodeAssert.deepEqual(
      shown?.changes.map((change) => [change.path, change.previousPath, change.changeType]),
      [
        ["a.ts", null, "new"],
        ["b.ts", null, "deleted"],
        ["c.ts", "old.ts", "rename-pure"],
      ],
    );
  });

  NodeTest.test("shows nothing without changes", () => {
    NodeAssert.equal(
      shownChanges("a", "/repo", "/repo", [source("working-tree", []), source("branch-range", [])]),
      undefined,
    );
    NodeAssert.equal(shownChanges("a", "/repo", "/repo", []), undefined);
  });
});

NodeTest.describe("withoutConflicts", () => {
  NodeTest.test(
    "leaves a monore conflict's paths out of the changes, which Conflicts lists",
    () => {
      const shown = shownChanges("a", "/notes", "/notes", [
        source("working-tree", ["a.md", "b.md", "c.md"]),
      ]);
      NodeAssert.deepEqual(
        withoutConflicts(shown?.changes ?? [], [
          { path: "b.md", markers: true },
          { path: "gone.md", markers: false },
        ]).map((change) => change.path),
        ["a.md", "c.md"],
      );
    },
  );
});
