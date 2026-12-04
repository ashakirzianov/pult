/**
 * The guide's reference of one extension, derived from its RPC group as Markdown: each call with its
 * input, result and errors, and each event source (a stream RPC) with its filter and its events'
 * `data`, the shapes printed from their Schemas' type side as TypeScript, a call's description from
 * Effect's `OpenRpc.Description`.
 */
import {
  Context,
  OpenRpc,
  Option,
  type Rpc,
  type RpcGroup,
  RpcSchema,
  type Schema,
  SchemaAST,
} from "../../host.ts";

/** A schema's type side as TypeScript, each property's description a comment before it. */
const typeText = (schema: Schema.Top): string => print(SchemaAST.toType(schema.ast), "", new Set());

/** `seen`: the object types being printed, so a recursive Schema refers back by name. */
const print = (ast: SchemaAST.AST, indent: string, seen: Set<SchemaAST.AST>): string => {
  const identifier = SchemaAST.resolveIdentifier(ast);
  switch (ast._tag) {
    case "Null":
      return "null";
    case "Undefined":
      return "undefined";
    case "Void":
      return "void";
    case "Never":
      return "never";
    case "Unknown":
      return "unknown";
    case "Any":
      return "any";
    case "String":
      return "string";
    case "Number":
      return "number";
    case "Boolean":
      return "boolean";
    case "BigInt":
      return "bigint";
    case "Symbol":
      return "symbol";
    case "ObjectKeyword":
      return "object";
    case "Literal":
      return typeof ast.literal === "bigint" ? `${ast.literal}n` : JSON.stringify(ast.literal);
    case "UniqueSymbol":
      return `typeof ${String(ast.symbol.description)}`;
    case "Enum":
      return ast.enums.map(([, value]) => JSON.stringify(value)).join(" | ");
    case "TemplateLiteral":
      return `\`${ast.parts
        .map((part) =>
          part._tag === "Literal" ? String(part.literal) : `\${${print(part, indent, seen)}}`,
        )
        .join("")}\``;
    case "Union":
      return ast.types.map((type) => print(type, indent, seen)).join(" | ");
    case "Arrays": {
      const elements = ast.elements.map(
        (element) => `${print(element, indent, seen)}${SchemaAST.isOptional(element) ? "?" : ""}`,
      );
      const [rest, ...after] = ast.rest.map((type) => print(type, indent, seen));
      if (elements.length === 0 && rest !== undefined && after.length === 0) {
        return `ReadonlyArray<${rest}>`;
      }
      return `readonly [${[...elements, ...(rest === undefined ? [] : [`...Array<${rest}>`]), ...after].join(", ")}]`;
    }
    case "Objects":
      return printObjects(ast, indent, seen);
    case "Suspend": {
      // A recursive Schema is printed whole once; a reference back into it, by its name.
      const target = ast.thunk();
      if (!seen.has(target)) return print(target, indent, seen);
      const name = SchemaAST.resolveIdentifier(target) ?? identifier;
      if (name === undefined) {
        throw new Error(
          "A recursive Schema in an RPC group has no identifier: annotate it with one.",
        );
      }
      return name;
    }
    case "Declaration": {
      // A class (a tagged error, say): its name and its fields. Anything else: its name, as Effect
      // states what it expects, and its type parameters.
      const [fields] = ast.typeParameters;
      if (
        identifier !== undefined &&
        ast.typeParameters.length === 1 &&
        fields?._tag === "Objects"
      ) {
        return `${identifier} ${printObjects(fields, indent, seen)}`;
      }
      const name = identifier ?? (ast.annotations?.["expected"] as string | undefined);
      if (name === undefined) {
        throw new Error(
          "A declared Schema in an RPC group has no identifier: annotate it with one.",
        );
      }
      return ast.typeParameters.length === 0
        ? name
        : `${name}<${ast.typeParameters.map((type) => print(type, indent, seen)).join(", ")}>`;
    }
  }
};

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

const comment = (description: string, indent: string): ReadonlyArray<string> => {
  const lines = description.replaceAll("*/", "*\\/").split("\n");
  return lines.length === 1
    ? [`${indent}/** ${lines[0]} */`]
    : [`${indent}/**`, ...lines.map((line) => `${indent} * ${line}`.trimEnd()), `${indent} */`];
};

const printObjects = (ast: SchemaAST.Objects, indent: string, seen: Set<SchemaAST.AST>): string => {
  if (ast.propertySignatures.length === 0 && ast.indexSignatures.length === 0) return "{}";
  seen.add(ast);
  const inner = `${indent}  `;
  const lines = [
    ...ast.propertySignatures.flatMap((property) => {
      const description = SchemaAST.resolveDescription(property.type);
      const optional = SchemaAST.isOptional(property.type) ? "?" : "";
      const key = String(property.name);
      return [
        ...(description === undefined ? [] : comment(description, inner)),
        `${inner}readonly ${IDENTIFIER.test(key) ? key : JSON.stringify(key)}${optional}: ${print(property.type, inner, seen)};`,
      ];
    }),
    ...ast.indexSignatures.map(
      (index) =>
        `${inner}readonly [key: ${print(index.parameter, inner, seen)}]: ${print(index.type, inner, seen)};`,
    ),
  ];
  seen.delete(ast);
  return `{\n${lines.join("\n")}\n${indent}}`;
};

const block = (label: string, schema: Schema.Top): string =>
  `${label}:\n\n\`\`\`ts\n${typeText(schema)}\n\`\`\``;

/** One extension's reference: `name` is what a watcher calls it by, `pult` in `pult.threads.launch`. */
export const reference = <Rpcs extends Rpc.Any>(
  name: string,
  group: RpcGroup.RpcGroup<Rpcs>,
): string => {
  const rpcs = [...group.requests.values()].map((rpc) => rpc as unknown as Rpc.AnyWithProps);
  const sections: string[] = [`## \`${name}\``];
  const calls = rpcs.filter((rpc) => !RpcSchema.isStreamSchema(rpc.successSchema));
  const events = rpcs.filter((rpc) => RpcSchema.isStreamSchema(rpc.successSchema));
  if (calls.length > 0) sections.push("### Calls");
  for (const rpc of calls) {
    sections.push(
      ...(SchemaAST.toType(rpc.payloadSchema.ast)._tag === "Void"
        ? [`#### \`${name}.${rpc._tag}()\``, ...description(rpc)]
        : [
            `#### \`${name}.${rpc._tag}(input)\``,
            ...description(rpc),
            block("Input", rpc.payloadSchema),
          ]),
      block("Result", rpc.successSchema),
      ...(SchemaAST.toType(rpc.errorSchema.ast)._tag === "Never"
        ? []
        : [block("Errors, thrown", rpc.errorSchema)]),
    );
  }
  if (events.length > 0) sections.push("### Events");
  for (const rpc of events) {
    const stream = rpc.successSchema as RpcSchema.Stream<Schema.Top, Schema.Top>;
    sections.push(
      `#### \`on(${name}.${rpc._tag}(filter), handler)\``,
      ...description(rpc),
      block("Filter", rpc.payloadSchema),
      block("The event's `data`", stream.success),
    );
  }
  return sections.join("\n\n");
};

const description = (rpc: Rpc.AnyWithProps): ReadonlyArray<string> =>
  Option.toArray(Context.getOption(rpc.annotations, OpenRpc.Description));
