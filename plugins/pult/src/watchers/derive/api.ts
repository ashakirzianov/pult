/**
 * A watcher's API object, derived from an extension's RPC group: each call a function returning a
 * promise, its input checked by the payload Schema, its declared failure thrown as the tagged error.
 * The fake answers the same calls with plain functions; both record each call, encoded, as data.
 */
import {
  Cause,
  Effect,
  Exit,
  Option,
  type Rpc,
  type RpcGroup,
  RpcSchema,
  Schema,
} from "../../host.ts";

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

/** What an extension implements a group's calls with: each the call's Effect, needing no services. */
export type Handlers<Rpcs extends Rpc.Any> = {
  readonly [R in Calls<Rpcs> as R["_tag"]]: (
    input: Rpc.Payload<R>,
  ) => Effect.Effect<Rpc.Success<R>, Rpc.Error<R>>;
};

/** What a watcher's test answers a call with, by its tag; a call with none answers `undefined` if its result admits it, and throws otherwise. */
export type Answers<Rpcs extends Rpc.Any> = {
  readonly [R in Calls<Rpcs> as R["_tag"]]?: (
    input: Rpc.Payload<R>,
  ) => Rpc.Success<R> | Promise<Rpc.Success<R>>;
};

/**
 * One call as data, `call` named as the watcher wrote it, `pult.threads.launch`. `input`, `result`
 * and `error` are encoded by the JSON codecs of the call's Schemas, so the record round-trips through
 * JSON; a `defect` (an input its Schema refused, a throw outside the call's errors, an answer its
 * Schema refused) keeps the input as given, made JSON as far as it goes.
 */
export type CallRecord =
  | {
      readonly call: string;
      readonly input: unknown;
      readonly outcome: "success";
      readonly result: unknown;
    }
  | {
      readonly call: string;
      readonly input: unknown;
      readonly outcome: "failure";
      readonly error: unknown;
    }
  | {
      readonly call: string;
      readonly input: unknown;
      readonly outcome: "defect";
      readonly message: string;
    };

/**
 * Where a handler's calls go: `start` is called as a call begins, before its input is checked, and
 * returns the function that records how it ended, in the place the call took when it began, so the
 * record keeps the order calls were made in whatever order they end. `start` throws to refuse the
 * call, as the runtime does once a handler's deadline has passed.
 */
export interface Recorder {
  readonly start: (call: string) => (entry: CallRecord) => void;
}

/** A call's input its payload Schema refused: the watcher's mistake, outside every call's errors. */
export class InvalidInput extends Schema.TaggedError<InvalidInput>()("InvalidInput", {
  call: Schema.String,
  message: Schema.String,
}) {}

const SEGMENT = /^[A-Za-z_$][\w$]*$/;

/**
 * The group's calls. Refused loudly: a tag segment that is no identifier (or is `__proto__`), a call
 * that is also a namespace of calls, and middleware, which a watcher's call would never run.
 */
const callsOf = <Rpcs extends Rpc.Any>(
  group: RpcGroup.RpcGroup<Rpcs>,
): ReadonlyArray<Rpc.AnyWithProps> => {
  const calls = [...group.requests.values()]
    .map((rpc) => rpc as unknown as Rpc.AnyWithProps)
    .filter((rpc) => !RpcSchema.isStreamSchema(rpc.successSchema));
  const tags = calls.map((rpc) => rpc._tag);
  for (const rpc of calls) {
    if (!rpc._tag.split(".").every((segment) => SEGMENT.test(segment) && segment !== "__proto__")) {
      throw new Error(`The call ${rpc._tag} is not a dotted path of identifiers.`);
    }
    if (tags.some((other) => other.startsWith(`${rpc._tag}.`))) {
      throw new Error(
        `The call ${rpc._tag} is also a namespace of calls: a watcher's API cannot hold both.`,
      );
    }
    if (rpc.middlewares.size > 0) {
      throw new Error(`The call ${rpc._tag} has middleware, which a watcher's API does not run.`);
    }
  }
  return calls;
};

/** A value as JSON as far as it goes, for what no Schema encodes. */
const asData = (value: unknown): unknown => {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return String(value);
  }
};

const message = (error: unknown): string =>
  error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : String(asData(error));

// A group whose Schemas need services fails its first call loudly: a watcher's calls provide none.
const encoder = (schema: Schema.Top): ((value: unknown) => unknown) =>
  Schema.encodeUnknownSync(Schema.toCodecJson(schema as Schema.Codec<unknown, unknown>));

/** How a call ended: its result, its declared failure, or anything else. */
type Answer =
  | { readonly _tag: "Success"; readonly value: unknown }
  | { readonly _tag: "Failure"; readonly error: unknown }
  | { readonly _tag: "Defect"; readonly error: unknown };

/** The API object over `invoke`, which answers a call's checked input. */
const derive = <Rpcs extends Rpc.Any>(
  name: string,
  group: RpcGroup.RpcGroup<Rpcs>,
  invoke: (rpc: Rpc.AnyWithProps, input: unknown) => Promise<Answer>,
  recorder: Recorder,
): Api<Rpcs> => {
  const api: Record<string, unknown> = Object.create(null);
  for (const rpc of callsOf(group)) {
    const call = `${name}.${rpc._tag}`;
    const encodeInput = encoder(rpc.payloadSchema);
    const encodeResult = encoder(rpc.successSchema);
    const encodeError = encoder(rpc.errorSchema);
    const fn = async (given: unknown): Promise<unknown> => {
      const record = recorder.start(call);
      const defect = (input: unknown, error: unknown): never => {
        record({ call, input, outcome: "defect", message: message(error) });
        throw error;
      };
      const checked = Effect.runSync(Effect.result(rpc.payloadSchema.makeEffect(given)));
      if (checked._tag === "Failure") {
        const refusal = new Schema.SchemaError(checked.failure).message;
        return defect(asData(given), new InvalidInput({ call, message: refusal }));
      }
      const input = checked.success;
      let encodedInput: unknown;
      try {
        encodedInput = encodeInput(input);
      } catch (error) {
        return defect(asData(given), new InvalidInput({ call, message: message(error) }));
      }
      const answer = await invoke(rpc, input);
      if (answer._tag === "Defect") return defect(encodedInput, answer.error);
      try {
        record(
          answer._tag === "Success"
            ? { call, input: encodedInput, outcome: "success", result: encodeResult(answer.value) }
            : { call, input: encodedInput, outcome: "failure", error: encodeError(answer.error) },
        );
      } catch (error) {
        return defect(
          encodedInput,
          new Error(`${call} answered what its Schema refuses: ${message(error)}`),
        );
      }
      if (answer._tag === "Failure") throw answer.error;
      return answer.value;
    };
    const path = rpc._tag.split(".");
    let level = api;
    for (const segment of path.slice(0, -1)) {
      level = (level[segment] ??= Object.create(null)) as Record<string, unknown>;
    }
    level[path[path.length - 1]!] = fn;
  }
  return api as Api<Rpcs>;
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

/** The fake of extension `name`'s API object for a watcher's tests: each call answered by `answers`, acting on nothing. */
export const fake = <Rpcs extends Rpc.Any>(
  name: string,
  group: RpcGroup.RpcGroup<Rpcs>,
  answers: NoInfer<Answers<Rpcs>>,
  recorder: Recorder,
): Api<Rpcs> => {
  const kinds = new Map(
    callsOf(group).map((rpc) => {
      const isError = Schema.is(rpc.errorSchema);
      const isResult = Schema.is(rpc.successSchema);
      return [rpc._tag, { isError, admitsVoid: isResult(undefined) }] as const;
    }),
  );
  return derive(
    name,
    group,
    async (rpc, input): Promise<Answer> => {
      const answer = (answers as Record<string, ((input: unknown) => unknown) | undefined>)[
        rpc._tag
      ];
      const kind = kinds.get(rpc._tag)!;
      if (answer === undefined) {
        if (kind.admitsVoid) return { _tag: "Success", value: undefined };
        const error = new Error(
          `The fake has no answer for ${name}.${rpc._tag}, whose result is not void.`,
        );
        return { _tag: "Defect", error };
      }
      try {
        return { _tag: "Success", value: await answer(input) };
      } catch (error) {
        return kind.isError(error) ? { _tag: "Failure", error } : { _tag: "Defect", error };
      }
    },
    recorder,
  );
};
