// Run with `node --test src/files/resolve.test.ts`.
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import type { Checkout } from "../changes/checkouts.ts";
import { endsWithKey, type ResolveInput, resolveThreadPath, SEARCHES_AT_ONCE } from "./resolve.ts";

const checkout = (root: string, projectId: string, branch?: string): Checkout => ({
  environmentId: "env",
  root,
  projectId,
  projectName: projectId,
  worktree: branch === undefined ? null : { branch },
});

const pult = checkout("/repos/pult", "pult");
const pultFix = checkout("/wt/pult-fix", "pult", "fix");
const star = checkout("/repos/pult-star", "pult-star");
const axis = checkout("/repos/axis", "axis");
const checkouts = [pult, star, axis, pultFix];

/** An environment whose files are `files`, by `pult:` path; each checkout's index lists those under it, after a turn of the microtask queue; `inFlight` the most searches running at once. */
function environment(
  files: ReadonlyArray<string>,
  failing: ReadonlyArray<string> = [],
  monoreRoot: string | null = null,
  all: ReadonlyArray<Checkout> = checkouts,
) {
  const searched: Array<string> = [];
  let running = 0;
  const inFlight = { most: 0 };
  const input = (path: string, checkoutRoot: string | null = "/repos/pult"): ResolveInput => ({
    path,
    checkoutRoot,
    projectId: "pult",
    checkouts: all,
    monoreRoot,
    exists: async (candidate) => files.includes(candidate),
    search: async ({ root }, key) => {
      searched.push(root);
      running += 1;
      inFlight.most = Math.max(inFlight.most, running);
      // Every search a resolution starts at once runs until here before any answers.
      await Promise.resolve();
      running -= 1;
      if (failing.includes(root)) throw new Error(`no index for ${root}`);
      return files
        .filter(
          (file) => file.startsWith(`${root}/`) && file.includes(key.split("/").at(-1) ?? key),
        )
        .map((file) => file.slice(root.length + 1));
    },
  });
  return { input, searched, inFlight };
}

NodeTest.describe("resolveThreadPath", () => {
  NodeTest.test(
    "opens a literal path that is there without searching, else searches the thread's checkout first",
    async () => {
      const { input, searched } = environment(["/wt/pult-fix/src/a.ts", "/repos/pult/src/a.ts"]);
      NodeAssert.deepEqual(await resolveThreadPath(input("src/a.ts", "/wt/pult-fix")), {
        kind: "open",
        path: "/wt/pult-fix/src/a.ts",
      });
      NodeAssert.deepEqual(await resolveThreadPath(input("/repos/pult/src/a.ts", "/wt/pult-fix")), {
        kind: "open",
        path: "/repos/pult/src/a.ts",
      });
      NodeAssert.deepEqual(searched, []);
      NodeAssert.deepEqual(await resolveThreadPath(input("/repos/axis/x.md")), {
        kind: "missing",
        key: "x.md",
        failed: undefined,
      });
      NodeAssert.deepEqual(searched, [
        "/repos/pult",
        "/repos/pult-star",
        "/repos/axis",
        "/wt/pult-fix",
      ]);
    },
  );

  NodeTest.test(
    "opens an absolute path under no checkout in place, else as a file of the kept monore checkout, the host's first",
    async () => {
      const { input, searched } = environment(
        [
          "/etc/hosts",
          "/pult/monore/owner/track/x.md",
          "/owner/track/both.md",
          "/pult/monore/owner/track/both.md",
        ],
        [],
        "/pult/monore/",
      );
      NodeAssert.deepEqual(await resolveThreadPath(input("/etc/hosts")), {
        kind: "open",
        path: "/etc/hosts",
      });
      NodeAssert.deepEqual(await resolveThreadPath(input("/repos/pult-starboard/a.ts")), {
        kind: "outside",
      });
      NodeAssert.deepEqual(await resolveThreadPath(input("/owner/track/x.md")), {
        kind: "open",
        path: "/pult/monore/owner/track/x.md",
      });
      NodeAssert.deepEqual(await resolveThreadPath(input("/owner/track/both.md")), {
        kind: "open",
        path: "/owner/track/both.md",
      });
      NodeAssert.deepEqual(await resolveThreadPath(input("/owner/track/y.md")), {
        kind: "outside",
      });
      NodeAssert.deepEqual(searched, []);
    },
  );

  NodeTest.test(
    "the thread's checkout wins outright: one match opens, several pick among themselves",
    async () => {
      const files = [
        "/repos/pult/src/files/paths.ts",
        "/repos/pult-star/src/files/paths.ts",
        "/repos/pult/src/profiles/paths.ts",
      ];
      const { input, searched } = environment(files);
      NodeAssert.deepEqual(await resolveThreadPath(input("files/paths.ts")), {
        kind: "open",
        path: "/repos/pult/src/files/paths.ts",
      });
      NodeAssert.deepEqual(searched, ["/repos/pult"]);
      const picked = await resolveThreadPath(input("paths.ts"));
      NodeAssert.equal(picked.kind, "pick");
      NodeAssert.deepEqual(
        picked.kind === "pick" && picked.candidates.map((candidate) => candidate.path),
        ["/repos/pult/src/files/paths.ts", "/repos/pult/src/profiles/paths.ts"],
      );
    },
  );

  NodeTest.test(
    "with none in the thread's checkout, searches the projects' roots, then the threads' worktrees, a bare basename too",
    async () => {
      const files = [
        "/repos/axis/README.md",
        "/repos/pult-star/README.md",
        "/wt/pult-fix/README.md",
        "/repos/axis/docs/plan.md",
        "/wt/pult-fix/NOTES.md",
      ];
      const { input, searched } = environment(files);
      const picked = await resolveThreadPath(input("README.md"));
      NodeAssert.deepEqual(
        picked.kind === "pick" && picked.candidates.map((candidate) => candidate.path),
        ["/repos/axis/README.md", "/repos/pult-star/README.md"],
      );
      NodeAssert.deepEqual(searched, ["/repos/pult", "/repos/pult-star", "/repos/axis"]);
      NodeAssert.deepEqual(await resolveThreadPath(input("docs/plan.md")), {
        kind: "open",
        path: "/repos/axis/docs/plan.md",
      });
      NodeAssert.deepEqual(await resolveThreadPath(input("NOTES.md")), {
        kind: "open",
        path: "/wt/pult-fix/NOTES.md",
      });
    },
  );

  NodeTest.test("keys an absolute path by its path in the checkout holding it", async () => {
    const { input } = environment(["/repos/axis/src/lib/a.ts"]);
    NodeAssert.deepEqual(await resolveThreadPath(input("/repos/pult-star/lib/a.ts")), {
      kind: "open",
      path: "/repos/axis/src/lib/a.ts",
    });
  });

  NodeTest.test(
    "leaves out a checkout whose search fails, and a miss names how many failed and the first error",
    async () => {
      const { input } = environment(["/repos/axis/x.ts"], ["/repos/pult", "/repos/pult-star"]);
      NodeAssert.deepEqual(await resolveThreadPath(input("x.ts")), {
        kind: "open",
        path: "/repos/axis/x.ts",
      });
      NodeAssert.deepEqual(await resolveThreadPath(input("y.ts")), {
        kind: "missing",
        key: "y.ts",
        failed: { count: 2, of: 4, first: "no index for /repos/pult" },
      });
    },
  );

  NodeTest.test(
    "with no checkout of its own, searches every checkout, a bounded number at a time",
    async () => {
      const many = [
        ...checkouts,
        ...Array.from({ length: SEARCHES_AT_ONCE * 2 }, (_, index) =>
          checkout(`/wt/copy-${index}`, "pult", `copy-${index}`),
        ),
      ];
      const { input, searched, inFlight } = environment(["/wt/copy-3/y.ts"], [], null, many);
      NodeAssert.deepEqual(await resolveThreadPath(input("./y.ts", null)), {
        kind: "open",
        path: "/wt/copy-3/y.ts",
      });
      NodeAssert.equal(searched.length, many.length);
      NodeAssert.equal(inFlight.most, SEARCHES_AT_ONCE);
    },
  );
});

NodeTest.describe("endsWithKey", () => {
  NodeTest.test("matches whole segments", () => {
    NodeAssert.equal(endsWithKey("src/files/paths.ts", "files/paths.ts"), true);
    NodeAssert.equal(endsWithKey("src/profiles/paths.ts", "files/paths.ts"), false);
    NodeAssert.equal(endsWithKey("paths.ts", "paths.ts"), true);
  });
});
