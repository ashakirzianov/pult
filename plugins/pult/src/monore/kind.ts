// A monore checkout as a VCS kind of the server's (`pult/decisions`, `vcs-driver-seam`): its driver
// and marker, with the calls given, registered into the server's `VcsDriverRegistry` for the
// caller's scope, so the server's services read a checkout as one from then on.
import { Effect, VcsDriverRegistry, type VcsWorkflow } from "../host.ts";
import * as MonoreDriver from "./driver.ts";

export const register = Effect.fn("MonoreKind.register")(function* (
  workflow: VcsWorkflow.VcsWorkflow,
) {
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  yield* registry.register({
    kind: "monore",
    marker: MonoreDriver.MONORE_MARKER,
    driver: yield* MonoreDriver.makeVcsDriver,
    workflow,
  });
});
