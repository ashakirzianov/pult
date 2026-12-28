// Pult: a hook point on the tools a thread's MCP lists and calls (docs/internals/plugins.md, Hook
// points). A thread the plugin's one scope gives a list lists and calls those tools alone; one it
// gives none, and a client outside a thread, what they do today less the tools the scope keeps.
// With no scope registered, the server's tools are upstream's.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- a visibility check, registering no tool.
import * as McpServer from "effect/ai/McpServer";

import * as McpInvocationContext from "./McpInvocationContext.ts";

interface ToolScope {
  /** The tools the thread lists and calls, by name; undefined where it has no list. */
  readonly listOf: (threadId: string) => ReadonlySet<string> | undefined;
  /** Whether a thread with no list, or a client outside a thread, is kept from the tool. */
  readonly isKept: (tool: string) => boolean;
}

export interface Holder {
  /** Holds `scope` until the caller's scope closes; a second registration while one is held is a defect. */
  readonly register: (scope: ToolScope) => Effect.Effect<void, never, Scope.Scope>;
  readonly current: () => ToolScope | undefined;
}

/** A shared holder, so the gate below and a plugin's registration see one scope. */
export class ThreadTools extends Context.Reference<Holder>("t3/mcp/ThreadTools", {
  defaultValue: () => make(),
}) {}

export const make = (): Holder => {
  let held: ToolScope | undefined;
  return {
    register: Effect.fn("ThreadTools.register")((scope: ToolScope) =>
      Effect.acquireRelease(
        Effect.suspend(() =>
          held === undefined
            ? Effect.sync(() => {
                held = scope;
              })
            : Effect.die(new Error("A thread tool scope is registered already.")),
        ),
        () =>
          Effect.sync(() => {
            if (held === scope) held = undefined;
          }),
      ),
    ),
    current: () => held,
  };
};

/** A fresh holder, for the server's MCP layer to share with its plugins. */
export const layer = Layer.sync(ThreadTools, make);

/** The calling thread's list, where the scope gives it one. */
export const listed = (tools: Holder, threadId: string | undefined) =>
  threadId === undefined ? undefined : tools.current()?.listOf(threadId);

/** Whether `tool_search` may offer the tool to a thread with no list. */
export const searchable = (tools: Holder, tool: string) => tools.current()?.isKept(tool) !== true;

/** Hides from the calling thread, in its list and its calls, each tool its list leaves out, or with no list each tool the scope keeps. */
export const layerVisibility = McpServer.visibility(
  Effect.gen(function* () {
    const tools = yield* ThreadTools;
    // Untraced: it runs once per tool on every list request.
    return Effect.fnUntraced(function* ({ method, target }: McpServer.MiddlewareOptions) {
      if (method !== "tools/list" && method !== "tools/call") return true;
      const scope = tools.current();
      if (scope === undefined) return true;
      const invocation = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
      const threadId = Option.getOrUndefined(invocation)?.thread?.threadId;
      const list = threadId === undefined ? undefined : scope.listOf(threadId);
      return list === undefined ? !scope.isKept(target) : list.has(target);
    });
  }),
  { global: true },
);
