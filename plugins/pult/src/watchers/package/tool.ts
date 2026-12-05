/**
 * An inline tool (design §8, §9): declared at a watcher's top level with `tool`, named on a launch's
 * `tools`, and answered by the watcher's `on(tool, handler)`, whose return is the tool's result. What
 * a launch binds with `with` travels as data on the launch and comes back with each call, beside the
 * thread's input in the call's `data`.
 */
import * as Schema from "effect/Schema";

const TOOL = Symbol.for("pult/watcher/Tool");

type AnyStruct = Schema.Struct<Schema.Struct.Fields>;

/** A JSON object: what a launch binds to a tool with no `bound` shape. */
export type Bindings = { readonly [key: string]: Schema.Json };

/** An inline tool as a launch names it: its name, and what `with` bound, as JSON. */
export interface ToolRef {
  readonly name: string;
  readonly bound?: Bindings;
}

/**
 * A declared inline tool, named on a launch as itself or as `tool.with(bound)`. `Data` is what its
 * call's event carries, the thread's input and what the launch bound; `Bound` what `with` takes.
 */
export interface Tool<Data = unknown, Bound = Bindings> {
  readonly [TOOL]: true;
  readonly name: string;
  readonly description: string;
  /** What the calling thread passes: the JSON Schema a provider is told, and the check of its call. */
  readonly input: AnyStruct;
  /** The shape of what `with` binds, checked on the launch; where unset, any JSON object. */
  readonly boundShape: AnyStruct | undefined;
  readonly with: (bound: Bound) => ToolRef;
  /** Never set: what the call's event's `data` is. */
  readonly "~data"?: Data;
}

export function tool<Input extends AnyStruct>(
  name: string,
  options: { readonly description: string; readonly input: Input },
): Tool<Input["Type"] & Bindings>;
export function tool<Input extends AnyStruct, Bound extends AnyStruct>(
  name: string,
  options: { readonly description: string; readonly input: Input; readonly bound: Bound },
): Tool<Input["Type"] & Bound["Type"], Bound["Type"]>;
export function tool(
  name: string,
  options: { readonly description: string; readonly input: AnyStruct; readonly bound?: AnyStruct },
): Tool<unknown, never> {
  const shape = options.bound;
  const encode =
    shape === undefined
      ? (value: unknown) => value
      : Schema.encodeUnknownSync(
          Schema.toCodecJson(shape) as unknown as Schema.Codec<unknown, unknown>,
        );
  return {
    [TOOL]: true,
    name,
    description: options.description,
    input: options.input,
    boundShape: shape,
    with: (value: unknown): ToolRef => ({ name, bound: encode(value) as Bindings }),
  };
}

export const isTool = (value: unknown): value is Tool =>
  typeof value === "object" && value !== null && TOOL in value;
