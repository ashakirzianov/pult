// `node --test src/turns/shown.test.ts`
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { lastShown } from "./shown.ts";

const read = { text: "" };
const unread = { failed: "gone" };
const files = ["/a/bundle.md", "/a/comments/1.md", "/a/comments/2.md"];

NodeTest.describe("lastShown", () => {
  NodeTest.test("is the final turn when every turn was read", () => {
    NodeAssert.equal(lastShown(files, [read, read, read]), "/a/comments/2.md");
  });

  NodeTest.test(
    "stops before the first turn that could not be read, whatever was read after it",
    () => {
      NodeAssert.equal(lastShown(files, [read, unread, read]), "/a/bundle.md");
    },
  );

  NodeTest.test("is none when the first turn could not be read", () => {
    NodeAssert.equal(lastShown(files, [unread, read, read]), undefined);
  });

  NodeTest.test("is the empty name on a page of no turns", () => {
    NodeAssert.equal(lastShown([], []), "");
  });
});
