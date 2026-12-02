// An ask's turns as files: the first is `bundle.md`, each later one `comments/<UTC time>-<author>.md`,
// named as the tracker names a task's comments, so their names order them. And the text of the user's
// turn: what they wrote, with each citation and attachment where its marker stands.
import { type Composed, Schema } from "../extension.ts";

export const FIRST_TURN = "bundle.md";
export const STATE_FILE = "state.yaml";
export const COMMENTS = "comments";

export type Author = "user" | "poster";

/** The file of a turn of `by` written at `at`, an ISO time, to the second. */
export const turnName = (at: string, by: Author) =>
  `${at.slice(0, 19).replaceAll(":", "")}Z-${by}.md`;

/** A later turn's time and author, by its file's name; undefined for a file that is no turn. */
export function parseTurnName(
  name: string,
): { readonly at: string; readonly by: Author } | undefined {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2})(\d{2})(\d{2})Z-(user|poster)\.md$/.exec(name);
  if (match === null) return undefined;
  const [, hour, minutes, seconds, by] = match;
  return { at: `${hour}:${minutes}:${seconds}.000Z`, by: by as Author };
}

/** A passage the user's turn cites, written where its marker stands in the text. */
export const AskCitation = Schema.Struct({
  /** The marker as the composer wrote it in the text. */
  marker: Schema.String,
  /** A file's lines, its path from the root where Pult can tell it, or a thread's message. */
  source: Schema.Union([
    Schema.Struct({
      file: Schema.String,
      lines: Schema.String,
      language: Schema.optional(Schema.String),
    }),
    Schema.Struct({ thread: Schema.String, message: Schema.String }),
  ]),
  quote: Schema.String,
  /** The user's comment on the passage. */
  comment: Schema.optional(Schema.String),
});
type AskCitation = typeof AskCitation.Type;

/** Each line of `text` quoted. */
const quotedLines = (text: string) =>
  text
    .split("\n")
    .map((line) => (line === "" ? ">" : `> ${line}`))
    .join("\n");

/** Languages whose lines read as Markdown in a quote; any other's are quoted as a fenced block. */
const PROSE = new Set(["md", "markdown", "text"]);

/**
 * A citation as the thread view draws one, as far as Markdown goes: its source (a file's path, a
 * chip when it is from the root, and its lines; or the thread's message) and the passage quoted,
 * then the comment made on it.
 */
function citationText(citation: AskCitation): string {
  const { source } = citation;
  const header =
    "file" in source ? `\`${source.file}\` · ${source.lines}` : "A message in the thread";
  const language = "file" in source ? (source.language ?? "diff") : "md";
  const fence = "`".repeat(
    Math.max(3, ...Array.from(citation.quote.matchAll(/`+/g), (run) => run[0].length + 1)),
  );
  const quote = PROSE.has(language)
    ? citation.quote.trimEnd()
    : `${fence}${language}\n${citation.quote.trimEnd()}\n${fence}`;
  const comment = citation.comment?.trim() ?? "";
  return `${quotedLines(`${header}\n\n${quote}`)}${comment === "" ? "" : `\n\n${comment}`}`;
}

/** The text with each citation written where its marker stands, as blocks of their own. */
export const withCitations = (text: string, citations: ReadonlyArray<AskCitation>) =>
  citations
    .reduce(
      (written, citation) =>
        written.replace(
          new RegExp(`\\n*${citation.marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n*`, "g"),
          () => `\n\n${citationText(citation)}\n\n`,
        ),
      text,
    )
    .trim();

/** What of the user's message a turn holds: no model and no mode, which the reply box has none of. */
export type Reply = Pick<Composed, "text" | "context" | "attachments">;

type ContextRecord = NonNullable<Reply["context"]>["records"][number];

/** A file or diff comment of the composer's, which its context carries. */
type FileComment = Extract<ContextRecord, { readonly kind: "review-comment" }>;

/** A file comment's marker in the composed text, or an assistant quote's link, which carries its quote. */
const CITATION_MARKER =
  /\[[^[\]\n]*\]\((?:t3-context:\/\/v1\/review-comment\/([A-Za-z0-9_-]+)|(t3-citation:\/\/v1\/[^\s)]+))\)/g;

/** An attachment's marker in the composed text, whose record in the context names the attachment. */
const ATTACHMENT_MARKER = /!?\[[^[\]\n]*\]\(t3-context:\/\/v1\/(?:image|file)\/([A-Za-z0-9_-]+)\)/g;

/**
 * The citations of a reply, each by its marker in the text: a file comment's lines from its record
 * in the composed context, its path as `fromRoot` reads it; an assistant quote's passage from its
 * link. A marker with neither stays in the text as written.
 */
function citationsOf(reply: Reply, fromRoot: (file: string) => string): ReadonlyArray<AskCitation> {
  const records = reply.context?.records ?? [];
  return Array.from(reply.text.matchAll(CITATION_MARKER)).flatMap(
    ([marker, contextId, link]): ReadonlyArray<AskCitation> => {
      if (link !== undefined) {
        const url = new URL(link);
        const [, , thread = "", message = ""] = url.pathname.split("/").map(decodeURIComponent);
        const quote = url.searchParams.get("text");
        const comment = url.searchParams.get("comment");
        return quote === null
          ? []
          : [
              {
                marker,
                source: { thread, message },
                quote,
                ...(comment === null ? {} : { comment }),
              },
            ];
      }
      const record = records.find(
        (each): each is FileComment =>
          each.kind === "review-comment" && "filePath" in each && each.contextId === contextId,
      );
      if (record === undefined) return [];
      return [
        {
          marker,
          source: {
            file: fromRoot(record.filePath),
            lines: record.rangeLabel,
            ...(record.fenceLanguage === undefined ? {} : { language: record.fenceLanguage }),
          },
          quote: record.diff,
          ...(record.text.trim() === "" ? {} : { comment: record.text }),
        },
      ];
    },
  );
}

/** The kinds of the reply's context a turn can hold; a reply with another is refused, since its poster is sent the turn's text alone. */
const HELD_KINDS: ReadonlySet<string> = new Set(["review-comment", "image", "file"]);

/** The first kind of the reply's context that a turn cannot hold, if any. */
export const unheldKind = (reply: Reply): string | undefined =>
  reply.context?.records.find((record) => !HELD_KINDS.has(record.kind))?.kind;

/** An attachment's name as the file it is saved as: nothing that parts a path, ends a link's `<…>` or the reader decodes. */
export const attachmentName = (name: string) => name.replace(/[/\\<>%\p{Cc}]/gu, "-");

/**
 * An attachment as the turn names it, by its path from the root, so the poster, who gets the text
 * alone, can open it: an image drawn, another file a chip where one opens it, else a link.
 */
function attachmentLink(
  attachment: Reply["attachments"][number],
  file: string,
  opensAsChip: (file: string) => boolean,
): string {
  if (attachment.type !== "image" && opensAsChip(file)) return `\`${file}\``;
  // A backtick left bare opens a code span, which takes the link apart.
  const label = attachment.name.replace(/[[\]\\`]/g, "\\$&");
  return `${attachment.type === "image" ? "!" : ""}[${label}](<${file}>)`;
}

/**
 * The text of the user's turn: theirs, with each citation quoted and each attachment named where
 * its marker stands, an attachment with no marker at the end; `files` names each attachment's
 * saved file by its id.
 */
export function replyText(
  reply: Reply,
  files: ReadonlyMap<string, string>,
  opensAsChip: (file: string) => boolean,
  fromRoot: (file: string) => string,
): string {
  const links = new Map(
    reply.attachments.map((attachment) => {
      const file = files.get(attachment.id);
      if (file === undefined)
        throw new Error(`unreachable: the attachment ${attachment.id} has no file`);
      return [attachment.id, attachmentLink(attachment, file, opensAsChip)] as const;
    }),
  );
  const placed = new Set<string>();
  const text = reply.text.replace(ATTACHMENT_MARKER, (marker, contextId: string) => {
    const record = reply.context?.records.find(
      (each) => "attachmentId" in each && each.contextId === contextId,
    );
    const id = record !== undefined && "attachmentId" in record ? record.attachmentId : undefined;
    const link = id === undefined ? undefined : links.get(id);
    if (id === undefined || link === undefined) return marker;
    placed.add(id);
    return link;
  });
  const rest = [...links].flatMap(([id, link]) => (placed.has(id) ? [] : [link]));
  return [withCitations(text, citationsOf(reply, fromRoot)), ...rest]
    .filter((part) => part !== "")
    .join("\n\n");
}
