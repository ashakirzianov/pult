/**
 * Pult's: the Effect RPC groups extensions register (`host.rpc.register`, `ExtensionContract.ts`),
 * each under a name unique on the server, with its handlers built, for the registering activation's
 * scope. What watchers can call of an extension is read here (monore `pult/decisions`,
 * `extension-contract`).
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Ref from "effect/Ref";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";

/** A group's name is a watcher's API object's: a lower-case identifier, and not `state`, which a handler gets beside them. */
const NAME_PATTERN = /^[a-z][A-Za-z0-9]*$/;
const RESERVED_NAMES: ReadonlySet<string> = new Set(["state"]);
/** A segment of a call's dotted tag, `threads.launch`, is a property of a watcher's API object. */
const SEGMENT_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export interface RegisteredRpcGroup {
  readonly extension: string;
  readonly name: string;
  readonly group: RpcGroup.RpcGroup<Rpc.Any>;
  /** The handlers as registered, by tag: each takes the call's payload and needs no service (`RpcHandler`). */
  readonly handlers: Readonly<Record<string, (payload: unknown) => unknown>>;
}

/**
 * Why a watcher's API cannot be derived from the group, as the derivation refuses it
 * (`plugins/pult/src/watchers/derive/`): a tag segment no identifier, a call that is also a
 * namespace of calls, or middleware, which a watcher's call never runs; or a call with no handler.
 */
const refusal = (
  group: RpcGroup.RpcGroup<Rpc.Any>,
  handlers: RegisteredRpcGroup["handlers"],
): string | undefined => {
  const tags = [...group.requests.keys()];
  for (const [tag, rpc] of group.requests) {
    if (
      !tag.split(".").every((segment) => SEGMENT_PATTERN.test(segment) && segment !== "__proto__")
    )
      return `the call "${tag}" is not a dotted path of identifiers`;
    if (tags.some((other) => other.startsWith(`${tag}.`)))
      return `the call "${tag}" is also a namespace of calls`;
    if ((rpc as Rpc.AnyWithProps).middlewares.size > 0)
      return `the call "${tag}" has middleware, which no watcher runs`;
  }
  const unhandled = tags.find((tag) => typeof handlers[tag] !== "function");
  if (unhandled !== undefined) return `the call "${unhandled}" has no handler`;
  return undefined;
};

export class ExtensionRpc extends Context.Service<
  ExtensionRpc,
  {
    /** Registers the group for the scope; a malformed or taken name is a defect, as a tool's is. */
    readonly register: (
      extension: string,
      name: string,
      group: RpcGroup.RpcGroup<Rpc.Any>,
      handlers: object,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** The groups registered now, by name. */
    readonly groups: Effect.Effect<ReadonlyMap<string, RegisteredRpcGroup>>;
  }
>()("t3/plugins/ExtensionRpc") {}

const make = Effect.gen(function* () {
  const registered = yield* Ref.make<ReadonlyMap<string, RegisteredRpcGroup>>(new Map());

  const register = Effect.fn("ExtensionRpc.register")(function* (
    extension: string,
    name: string,
    group: RpcGroup.RpcGroup<Rpc.Any>,
    handlers: object,
  ) {
    if (!NAME_PATTERN.test(name) || RESERVED_NAMES.has(name))
      return yield* Effect.die(
        new Error(
          `Extension "${extension}" registers the RPC group "${name}", not an identifier or a name a watcher's handler already has.`,
        ),
      );
    const own = handlers as RegisteredRpcGroup["handlers"];
    const refused = refusal(group, own);
    if (refused !== undefined)
      return yield* Effect.die(
        new Error(`Extension "${extension}" registers the RPC group "${name}": ${refused}.`),
      );
    const taken = yield* Ref.modify(registered, (groups) => {
      const owner = groups.get(name);
      if (owner !== undefined) return [owner.extension, groups] as const;
      const next = new Map(groups);
      next.set(name, {
        extension,
        name,
        group,
        handlers: own,
      });
      return [undefined, next] as const;
    });
    if (taken !== undefined)
      return yield* Effect.die(
        new Error(
          `Extension "${extension}" registers the RPC group "${name}", which "${taken}" has.`,
        ),
      );
    yield* Effect.addFinalizer(() =>
      Ref.update(registered, (groups) => {
        const next = new Map(groups);
        next.delete(name);
        return next;
      }),
    );
  });

  return ExtensionRpc.of({
    register,
    groups: Ref.get(registered),
  });
});

export const layer = Layer.effect(ExtensionRpc, make);
