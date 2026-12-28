/**
 * What a watcher sees of an extension's calls (design §2 and §4): the API object's type, derived
 * from the extension's RPC group (`./calls.ts` derives the object), and the errors a call throws.
 */
import * as Schema from "effect/Schema";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcSchema from "effect/rpc/RpcSchema";

/** A call: an RPC of the group whose success is not a stream. */
export type Calls<Rpcs extends Rpc.Any> = Rpcs extends Rpc.Any
  ? [Rpc.SuccessSchema<Rpcs>] extends [RpcSchema.Stream<Schema.Top, Schema.Top>]
    ? never
    : Rpcs
  : never;

/** A call as a watcher sees it. */
export type Call<R> = (input: Rpc.PayloadConstructor<R>) => Promise<Rpc.Success<R>>;

/** The names at one level of the API object: the segment of each tag after `Prefix`. */
type Names<Tag extends string, Prefix extends string> = Tag extends `${Prefix}${infer Rest}`
  ? Rest extends `${infer Head}.${string}`
    ? Head
    : Rest
  : never;

/** The API object: a dotted tag, `threads.launch`, is the nested function `api.threads.launch`. */
export type Api<Rpcs extends Rpc.Any, Prefix extends string = ""> = {
  readonly [Name in Names<Calls<Rpcs>["_tag"], Prefix>]: [
    Rpc.ExtractTag<Calls<Rpcs>, `${Prefix}${Name}`>,
  ] extends [never]
    ? Api<Rpcs, `${Prefix}${Name}.`>
    : Call<Rpc.ExtractTag<Calls<Rpcs>, `${Prefix}${Name}`>>;
};

/** What the call names is not there: a thread, a task, a file, a failure event. */
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {
  call: Schema.String,
  message: Schema.String,
}) {}

/** The call was refused, and why: what it asked is not allowed, or could not be done. */
export class Refused extends Schema.TaggedError<Refused>()("Refused", {
  call: Schema.String,
  message: Schema.String,
}) {}

/** What a call may throw that its watcher can act on, beside a defect. */
export const CallError = Schema.Union([NotFound, Refused]);
