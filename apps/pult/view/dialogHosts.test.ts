// Run with `node --test view/dialogHosts.test.ts`.
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { makeDialogHosts } from "./dialogHosts.ts";

NodeTest.test("a dialog shows once with two roots, from the root the user last used", () => {
  const hosts = makeDialogHosts<string>();
  const mounting = (roots: readonly string[]) => roots.filter((root) => hosts.owns(root));

  hosts.add("pane");
  hosts.add("composer");
  NodeAssert.deepEqual(mounting(["pane", "composer"]), ["pane"]);

  hosts.claim("composer");
  NodeAssert.deepEqual(mounting(["pane", "composer"]), ["composer"]);

  hosts.remove("composer");
  NodeAssert.deepEqual(mounting(["pane"]), ["pane"]);
  hosts.remove("pane");
  NodeAssert.deepEqual(mounting(["pane"]), []);
});
