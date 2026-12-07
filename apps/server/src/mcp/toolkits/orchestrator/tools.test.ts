import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { OrchestratorToolkit } from "./tools.ts";

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
  // Pult: `tag` takes both its fields, and the other actions neither.
  expect(Exit.isSuccess(decode({ action: "tag", tag: "pult:channel:work", tagged: true }))).toBe(
    true,
  );
  expect(Exit.isFailure(decode({ action: "tag", tag: "pult:channel:work" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "tag", tagged: false }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "tag", tag: "x".repeat(65), tagged: true }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "rename", title: "New", tag: "a", tagged: true }))).toBe(
    true,
  );
});
