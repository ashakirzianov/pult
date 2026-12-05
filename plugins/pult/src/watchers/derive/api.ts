/**
 * The API object a watcher's handler gets: the derivation of `@pult/watcher` (`../package/calls.ts`)
 * with each call run by the extension's handlers.
 */
import { Cause, Effect, Exit, Option, type Rpc, type RpcGroup } from "../../host.ts";
import type { Api, Calls } from "../package/api.ts";
import { type Answer, derive, type Recorder } from "../package/calls.ts";

export type { Api, Call, Calls } from "../package/api.ts";
export {
  type Answers,
  type CallRecord,
  fake,
  InvalidInput,
  type Recorder,
} from "../package/calls.ts";

/** What an extension implements a group's calls with: each the call's Effect, needing no services. */
export type Handlers<Rpcs extends Rpc.Any> = {
  readonly [R in Calls<Rpcs> as R["_tag"]]: (
    input: Rpc.Payload<R>,
  ) => Effect.Effect<Rpc.Success<R>, Rpc.Error<R>>;
};

/** The API object a watcher's handler gets of extension `name`, its calls run by the group's handlers. */
export const api = <Rpcs extends Rpc.Any>(
  name: string,
  group: RpcGroup.RpcGroup<Rpcs>,
  handlers: NoInfer<Handlers<Rpcs>>,
  recorder: Recorder,
): Api<Rpcs> =>
  derive(
    name,
    group,
    async (rpc, input) => {
      const handler = (
        handlers as unknown as Record<string, (input: unknown) => Effect.Effect<unknown>>
      )[rpc._tag]!;
      const exit = await Effect.runPromiseExit(handler(input));
      if (Exit.isSuccess(exit)) return { _tag: "Success", value: exit.value };
      return Option.match(Cause.findErrorOption(exit.cause), {
        onSome: (error): Answer => ({ _tag: "Failure", error }),
        onNone: (): Answer => ({ _tag: "Defect", error: Cause.squash(exit.cause) }),
      });
    },
    recorder,
  );
