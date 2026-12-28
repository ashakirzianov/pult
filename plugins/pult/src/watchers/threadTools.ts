/**
 * A launch's own list of tools (design §8, §9), held through the server's hook point `ThreadTools`
 * and kept in `thread-tools.json` from before the launch, so it outlives a restart. An inline tool is
 * registered on the server's MCP by name, kept to the lists naming it, answered by the runtime.
 */
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";

import {
  Effect,
  Exit,
  McpInvocationContext,
  McpSchema,
  McpServer,
  FileSystem,
  Layer,
  McpToolAccess,
  Path,
  Schema,
  Semaphore,
  ThreadTools,
  Tool,
  Toolkit,
  toolkitRegistration,
} from "../host.ts";
import type { Star } from "../stars/stars.ts";
import type { Bindings } from "./package/tool.ts";
import type { InlineTool, ToolCall } from "./runtime.ts";
import { readJson, writeJson } from "./store.ts";

/** A thread's list as its launch gave it: the server's tools by name, and the watcher's inline tools. */
export interface Binding {
  readonly star: string;
  readonly watcher: string;
  readonly server: ReadonlyArray<string>;
  readonly inline: ReadonlyArray<{ readonly name: string; readonly bound: Bindings }>;
  /** Set until its launch is known to have made the thread: a later launch's list replaces it. */
  readonly pending?: true;
}

/** A launch's `tools`, as the payload decodes it. */
export type Tools =
  | "all"
  | ReadonlyArray<string | { readonly name: string; readonly bound?: Bindings | undefined }>;

/** What a running version's inline tool needs to be named on a launch: its shapes, by name. */
type Declared = ReadonlyMap<string, InlineTool>;

/** What the plugin's other parts call. */
export interface ThreadToolsApi {
  /**
   * Checks a launch's `tools` against the server's tools and the caller's inline tools and keeps the
   * thread's list, pending until `launched`; `"all"` keeps none. A thread keeps the list of the launch
   * that made it. Fails with why the list is refused.
   */
  readonly bind: (
    caller: { readonly star: Star; readonly watcher: string; readonly tools: Declared },
    threadId: string,
    tools: Tools,
  ) => Effect.Effect<void, string>;
  /** The thread's launch succeeded: its list, if pending, is its own from now on. */
  readonly launched: (threadId: string) => Effect.Effect<void, string>;
  /** Registers the inline tools of a version as it starts to run. */
  readonly running: (
    star: Star,
    watcher: string,
    tools: ReadonlyArray<InlineTool>,
  ) => Effect.Effect<void>;
}

/** A watcher's shape as the server's MCP takes it: decoded and encoded with no services. */
type PlainStruct = Schema.Struct<{ readonly [key: string]: Schema.Codec<unknown, unknown> }>;

/** Each bound shape's check, compiled once: the bound as its shape keeps it, keys it does not name dropped. */
const boundChecks = new WeakMap<object, (bound: unknown) => Exit.Exit<unknown, unknown>>();
const boundCheckOf = (shape: PlainStruct) => {
  const known = boundChecks.get(shape);
  if (known !== undefined) return known;
  const codec = Schema.toCodecJson(shape) as unknown as Schema.Codec<unknown>;
  const decode = Schema.decodeUnknownExit(codec);
  const encode = Schema.encodeUnknownExit(codec);
  const check = (bound: unknown) => {
    const decoded = decode(bound);
    return Exit.isSuccess(decoded) ? encode(decoded.value) : decoded;
  };
  boundChecks.set(shape, check);
  return check;
};

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

const encodeInput = (tool: InlineTool) =>
  Schema.encodeUnknownEffect(
    Schema.toCodecJson(tool.input as unknown as PlainStruct) as unknown as Schema.Codec<unknown>,
  );

/** An inline tool as the server's MCP declares it, answered by `answer`. */
const registration = (
  tool: InlineTool,
  answer: (threadId: string, input: unknown) => Effect.Effect<unknown, string>,
) => {
  const declared = Tool.make(tool.name, {
    description: tool.description,
    parameters: tool.input as unknown as PlainStruct,
    // MCP takes a structured result as an object only (the runtime holds a handler's return to one).
    success: Schema.Record(Schema.String, Schema.Json),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext.McpInvocationContext],
  })
    .annotate(Tool.Title, tool.name)
    // Thread-bound: only a thread whose list names it is answered.
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
  const kit = Toolkit.make(declared);
  return toolkitRegistration(
    kit,
    McpToolAccess.toLayer(kit, {
      [tool.name]: McpToolAccess.actsAsCaller((params: unknown) =>
        Effect.gen(function* () {
          const invocation = yield* McpInvocationContext.McpInvocationContext;
          const threadId = invocation.thread?.threadId;
          if (threadId === undefined)
            return yield* failure(`The tool ${tool.name} answers a thread only.`);
          const input = yield* encodeInput(tool)(params).pipe(
            Effect.mapError((error) => failure(error.message)),
          );
          return yield* answer(threadId, input).pipe(Effect.mapError(failure));
        }),
      ),
    } as never),
  );
};

/** The JSON Schema and description an inline tool is declared with: two versions that agree share one. */
const definitionOf = (tool: InlineTool) =>
  JSON.stringify([tool.description, Tool.getJsonSchemaFromSchema(tool.input)]);

export const make = Effect.fn("Watchers.threadTools")(function* (
  file: string,
  /** The runtime's `call`, which the runtime made after this is reached through. */
  call: (request: ToolCall) => Effect.Effect<unknown, string>,
) {
  const mcp = yield* McpServer.McpServer;
  const holder = yield* ThreadTools.ThreadTools;
  const scope = yield* Effect.scope;
  const services = yield* Effect.context<Layer.Services<ReturnType<typeof registration>>>();
  const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  /** One writer of the bindings and their file at a time. */
  const lock = yield* Semaphore.make(1);

  const bindings = new Map<string, { readonly binding: Binding; readonly names: Set<string> }>();
  const keep = (threadId: string, binding: Binding) =>
    bindings.set(threadId, {
      binding,
      names: new Set([...binding.server, ...binding.inline.map((each) => each.name)]),
    });
  const stored = yield* readJson<Record<string, Binding>>(file, {}).pipe(
    Effect.catchCause((cause) =>
      Effect.as(
        Effect.logWarning("Could not read the watchers' threads' tools; none is kept.", { cause }),
        {},
      ),
    ),
  );
  for (const [threadId, binding] of Object.entries(stored)) keep(threadId, binding);
  /** The inline tools registered, by name: their definition, and the watcher that last declared it. */
  const registered = new Map<string, { readonly definition: string; readonly by: string }>();

  yield* holder.register({
    listOf: (threadId) => bindings.get(threadId)?.names,
    isKept: (tool) => registered.has(tool),
  });

  const answer = (tool: string) => (threadId: string, input: unknown) =>
    Effect.suspend(() => {
      const kept = bindings.get(threadId)?.binding;
      const named = kept?.inline.find((each) => each.name === tool);
      if (kept === undefined || named === undefined)
        return Effect.fail(`This thread was not launched with the tool ${tool}.`);
      return call({
        star: kept.star,
        watcher: kept.watcher,
        tool,
        threadId,
        input,
        bound: named.bound,
      });
    });

  /** Registers a watcher's inline tool on the server's MCP; why not, where it cannot be. */
  const register = Effect.fn("Watchers.threadTools.register")(function* (
    by: string,
    tool: InlineTool,
  ) {
    const definition = definitionOf(tool);
    const known = registered.get(tool.name);
    if (known?.definition === definition) return;
    if (known !== undefined && known.by !== by)
      return yield* Effect.fail(
        `The tool name ${tool.name} is the watcher ${known.by}'s, declared otherwise: give yours another name.`,
      );
    if (known === undefined && mcp.tools.some((each) => each.tool.name === tool.name))
      return yield* Effect.fail(
        `${tool.name} is a tool of the server's: give the inline tool another name.`,
      );
    // Registered for the plugin's activation, as its other tools are; a later one replaces it by name.
    yield* Layer.buildWithScope(registration(tool, answer(tool.name)), scope).pipe(
      Effect.provide(services),
    );
    registered.set(tool.name, { definition, by });
  });

  const save = () =>
    writeJson(
      file,
      Object.fromEntries([...bindings].map(([threadId, { binding }]) => [threadId, binding])),
    ).pipe(
      Effect.provide(files),
      Effect.mapError((error) => `Could not keep the thread's tools: ${error.message}`),
    );

  const bind: ThreadToolsApi["bind"] = Effect.fn("Watchers.threadTools.bind")(
    function* (caller, threadId, tools) {
      if (tools === "all") return;
      const by = `${caller.star.id}/${caller.watcher}`;
      const server: Array<string> = [];
      const inline: Array<{ readonly name: string; readonly bound: Bindings }> = [];
      const named = new Set<string>();
      for (const each of tools) {
        const name = typeof each === "string" ? each : each.name;
        if (named.has(name)) return yield* Effect.fail(`The tool ${name} is named twice.`);
        named.add(name);
        if (typeof each === "string") {
          if (registered.has(name) || !mcp.tools.some((tool) => tool.tool.name === name))
            return yield* Effect.fail(
              registered.has(name)
                ? `${name} is an inline tool: name it by its tool(...), not by its name.`
                : `The server has no tool ${name}.`,
            );
          server.push(name);
          continue;
        }
        const declared = caller.tools.get(name);
        if (declared === undefined)
          return yield* Effect.fail(`The watcher declares no inline tool ${name}.`);
        const bound = yield* boundOf(declared, each.bound);
        yield* register(by, declared);
        inline.push({ name, bound });
      }
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          if (bindings.get(threadId)?.binding.pending !== true && bindings.has(threadId)) return;
          keep(threadId, {
            star: caller.star.id,
            watcher: caller.watcher,
            server,
            inline,
            pending: true,
          });
          yield* save();
        }),
      );
    },
  );

  const launched: ThreadToolsApi["launched"] = (threadId) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const kept = bindings.get(threadId)?.binding;
        if (kept?.pending !== true) return;
        const { pending: _, ...binding } = kept;
        keep(threadId, binding);
        yield* save();
      }),
    );

  /** What a launch binds to `tool`, checked by its shape, or any JSON object apart from its input. */
  const boundOf = (tool: InlineTool, given: Bindings | undefined) =>
    Effect.suspend((): Effect.Effect<Bindings, string> => {
      if (tool.boundShape !== undefined) {
        const kept = boundCheckOf(tool.boundShape as unknown as PlainStruct)(given ?? {});
        return Exit.isSuccess(kept)
          ? Effect.succeed(kept.value as Bindings)
          : Effect.fail(`What the launch binds to ${tool.name} does not match its bound.`);
      }
      const both = Object.keys(given ?? {}).filter((key) => Object.hasOwn(tool.input.fields, key));
      return both.length === 0
        ? Effect.succeed(given ?? {})
        : Effect.fail(
            `The launch binds ${both.join(", ")} to ${tool.name}, which its input names.`,
          );
    });

  const running: ThreadToolsApi["running"] = (star, watcher, tools) =>
    Effect.forEach(tools, (tool) =>
      register(`${star.id}/${watcher}`, tool).pipe(
        Effect.catch((message) =>
          Effect.logWarning("Could not register a watcher's inline tool.", {
            starId: star.id,
            watcher,
            tool: tool.name,
            message,
          }),
        ),
      ),
    ).pipe(Effect.asVoid);

  return { bind, launched, running } satisfies ThreadToolsApi;
});
