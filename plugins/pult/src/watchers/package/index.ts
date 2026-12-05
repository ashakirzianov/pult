/**
 * `@pult/watcher`, the one module a watcher imports (design §1, §2, §5, §9). It imports Effect alone:
 * a watcher's typecheck reads these files with Effect's declarations (`../typecheck.ts`), and the
 * runtime hands a watcher this module's values through the shim above its versions (`../versions.ts`).
 */
export * as Schema from "effect/Schema";
export {
  type Context,
  type Event,
  type EventSource,
  type Handler,
  type On,
  type Options,
  type State,
  type ToolHandler,
  type Watcher,
  on,
  watcher,
} from "./watcher.ts";
export { type Api, NotFound, Refused } from "./api.ts";
export { type Bindings, type Tool, type ToolRef, tool } from "./tool.ts";
export type { CallRecord } from "./calls.ts";
export { monore } from "./monore.ts";
export { pult } from "./pult.ts";
export { deliver, type Fake, fake, test } from "./testing.ts";
