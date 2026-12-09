// A Star's folder and its record, in either form the plugin serves until the old one's code is removed
// (monore `pult/decisions/star-bundle.md`): a folder of `.pult/stars` with its record in `.pult/star.yaml`,
// or the bundle `.pult/<name>.star` whose head's front matter is its record. The layout, the parse, the
// text, and the rewrite that keeps the Star's other lines. The plugin is the formats' only reader and writer.
import { type Channel, isChannel } from "./channels.ts";

/** Where a server's Stars of the old form live, beside its home (`starsDirectory`). */
export const STARS_DIRECTORY = ".pult/stars";

/**
 * A Star's form: `folder`, a folder of `.pult/stars` with `.pult/star.yaml` and the `AGENTS.md` Pult
 * writes; `bundle`, a folder `<name>.star` of `.pult` itself, its record its head's front matter.
 */
export type StarForm = "folder" | "bundle";

/** The suffix of a Star's bundle, which tells it from what else `.pult` holds (`monore/`, `asks/`). */
export const STAR_BUNDLE_SUFFIX = ".star";

/** A bundle's head, which holds its record in its front matter. */
export const HEAD_FILE = "bundle.md";

/** The name a Star created with none is stamped with, and the one a record with an empty name is shown by. */
export const DEFAULT_STAR_NAME = "Star";

/** The folder a Star with no name is created in, then `star-2`, `star-3` and on. */
const DEFAULT_STAR_FOLDER = "star";

/** The folder a Star named `name` is created in, before `-2` and on where it is taken: the name's slug, or `star` for none. */
export function starFolder(name: string | undefined): string {
  const slug = (name ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return slug || DEFAULT_STAR_FOLDER;
}

/** What of a Star's folder is Pult's beside `AGENTS.md`. */
export const SYSTEM_DIRECTORY = ".pult";

export const RECORD_FILE = `${SYSTEM_DIRECTORY}/star.yaml`;

/** A Star's channels, a folder each holding its transcripts, a folder per environment (`transcript.ts`). */
export const CHANNELS_DIRECTORY = `${SYSTEM_DIRECTORY}/channels`;

export const AGENTS_FILE = "AGENTS.md";

/** The Star's own instructions, which `AGENTS.md` loads: empty at creation. */
export const INSTRUCTIONS_FILE = "instructions.md";

export const STAR_PROJECT_ICON = { kind: "emoji", emoji: "🌟" } as const;

/** The tint a record without one reads as. */
const DEFAULT_TINT = "amber";

/** The default channel of a record without `default-channel`, or whose value is no slug. */
const MAIN_CHANNEL: Channel = "main";

/**
 * A Star's record: who it is. `name` is empty until the user or the Star names it, `description`
 * until one of them writes what the Star is for (`pult_star_list` lists it).
 */
export interface StarRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly tint: string;
  readonly created: string;
  /** `default-channel`, the channel the page opens and where a message naming none lands: `main` where absent or no slug. */
  readonly defaultChannel: Channel;
  /** The `default-channel` written that is no slug, which reads as `main` and is told to the Star; undefined where none is. */
  readonly misnamedDefaultChannel?: string | undefined;
}

export interface RecordFields {
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly tint?: string | undefined;
}

/** What creation stamps into the template's head beside a name: who the Star is and since when. */
export interface StampedFields extends RecordFields {
  readonly id?: string | undefined;
  readonly created?: string | undefined;
}

/** How a Star is named where it has no name: its project's title, the page's card. */
export const starName = (record: Pick<StarRecord, "name">) =>
  record.name.trim() || DEFAULT_STAR_NAME;

/**
 * Whether a project's root is a Star's folder or anywhere inside one, ours or another home's: a folder
 * of a `.pult/stars` directory, or a `.star` bundle of a `.pult`. Inside, since a watcher launches in a
 * role's folder (`roles/<role>/`) and a launch makes a project of its path.
 */
export function isInStarFolder(root: string): boolean {
  return (
    /(^|[/\\])\.pult[/\\]stars[/\\][^/\\]+([/\\]|$)/.test(root) ||
    /(^|[/\\])\.pult[/\\][^/\\.][^/\\]*\.star([/\\]|$)/.test(root)
  );
}

/** A text's front matter as its lines, and where its body starts; undefined for a text without one. */
export function frontMatter(
  text: string,
): { readonly lines: string[]; readonly bodyStart: number } | undefined {
  const opening = /^---\r?\n/.exec(text);
  if (opening === null) return undefined;
  const closing = /^---[ \t]*(\r?\n|$)/m;
  const rest = text.slice(opening[0].length);
  const match = closing.exec(rest);
  if (match === null) return undefined;
  const block = rest.slice(0, match.index);
  return {
    lines: block === "" ? [] : block.replace(/\r?\n$/, "").split(/\r?\n/),
    bodyStart: opening[0].length + match.index + match[0].length,
  };
}

/** A line's key and value: a plain scalar, or a quoted one. */
export function entry(line: string): { readonly key: string; readonly value: string } | undefined {
  const match = /^([A-Za-z0-9_-]+):[ \t]*(.*?)[ \t]*$/.exec(line);
  if (match === null) return undefined;
  const [, key = "", raw = ""] = match;
  return { key, value: unquote(raw) };
}

function unquote(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Not a JSON string after all: taken as written.
    }
  }
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)
    return raw.slice(1, -1).replaceAll("''", "'");
  return raw;
}

/** A value as Pult writes it: a JSON string, which is YAML's double-quoted one. */
export const quoted = (value: string) => JSON.stringify(value);

/** A file's front matter, by key, and its body; undefined for a file without one. */
export function readFrontMatter(
  text: string,
): { readonly fields: ReadonlyMap<string, string>; readonly body: string } | undefined {
  const matter = frontMatter(text);
  if (matter === undefined) return undefined;
  return { fields: fieldsOf(matter.lines), body: text.slice(matter.bodyStart) };
}

/** Each line's key and value, by key; a line of another shape is left out. */
export const fieldsOf = (lines: ReadonlyArray<string>) =>
  new Map(
    lines.flatMap((line) => {
      const parsed = entry(line);
      return parsed === undefined ? [] : [[parsed.key, parsed.value] as const];
    }),
  );

/** The Star's record in `.pult/star.yaml`, which is one wherever it holds an `id`; undefined for a file without. */
export function parseRecord(text: string): StarRecord | undefined {
  const fields = fieldsOf(text.split(/\r?\n/));
  const id = fields.get("id");
  if (id === undefined || id === "") return undefined;
  const defaultChannel = fields.get("default-channel");
  return {
    id,
    name: fields.get("name") ?? "",
    // One line as written: a YAML block scalar reads as its indicator, wrong where everyone sees it.
    description: fields.get("description") ?? "",
    tint: fields.get("tint") || DEFAULT_TINT,
    created: fields.get("created") ?? "",
    defaultChannel:
      defaultChannel !== undefined && isChannel(defaultChannel) ? defaultChannel : MAIN_CHANNEL,
    ...(defaultChannel === undefined || isChannel(defaultChannel)
      ? {}
      : { misnamedDefaultChannel: defaultChannel }),
  };
}

/** A record's `text` with `changes` written, each key's line rewritten in place or added at the end. */
export function withRecordFields(text: string, changes: StampedFields): string {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const pending = new Map(Object.entries(changes).filter(([, value]) => value !== undefined));
  const lines = (text === "" ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/)).map((line) => {
    const key = entry(line)?.key;
    const value = key === undefined ? undefined : pending.get(key);
    if (key === undefined || value === undefined) return line;
    pending.delete(key);
    return `${key}: ${quoted(value)}`;
  });
  for (const [key, value] of pending) lines.push(`${key}: ${quoted(value)}`);
  return lines.map((line) => line + newline).join("");
}

/**
 * The record in a bundle's head, its front matter, which is one wherever it holds an `id`; undefined for a
 * head without. The head names no default channel: channels leave the Star in the new form (design §10), so
 * a bundle's is `main` until the old form's code is removed.
 */
export function parseHead(text: string): StarRecord | undefined {
  const matter = frontMatter(text);
  if (matter === undefined) return undefined;
  const record = parseRecord(matter.lines.join("\n"));
  if (record === undefined) return undefined;
  const { misnamedDefaultChannel: _, ...rest } = record;
  return { ...rest, defaultChannel: MAIN_CHANNEL };
}

/** A head's `text` with `changes` written into its front matter as `withRecordFields` writes a record, its body kept; undefined for a head without front matter. */
export function withHeadFields(text: string, changes: StampedFields): string | undefined {
  const matter = frontMatter(text);
  if (matter === undefined) return undefined;
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const block = matter.lines.map((line) => line + newline).join("");
  return `---${newline}${withRecordFields(block, changes)}---${newline}${text.slice(matter.bodyStart)}`;
}

export function newRecord(id: string, created: string, name = ""): StarRecord {
  return { id, name, description: "", tint: DEFAULT_TINT, created, defaultChannel: MAIN_CHANNEL };
}

export function recordText(record: StarRecord): string {
  return `id: ${quoted(record.id)}
name: ${quoted(record.name)}
description: ${quoted(record.description)}
tint: ${quoted(record.tint)}
created: ${quoted(record.created)}
default-channel: ${quoted(record.defaultChannel)}
`;
}

/** A bundle's head with the record as its front matter, the fields `parseHead` reads, and no body. */
export function headText(record: StarRecord): string {
  return `---
id: ${quoted(record.id)}
name: ${quoted(record.name)}
description: ${quoted(record.description)}
tint: ${quoted(record.tint)}
created: ${quoted(record.created)}
---
`;
}
