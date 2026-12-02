// The asks from before their folders, one JSON record each in the extension's data folder and a page
// in the asks folder, converted once into folders (`asks.ts`). Removed one release after it ships,
// with what reads the old records (`pult/tasks/asks-redesign.task`, unit 4).
import { DateTime, Effect, FileSystem, Path, Schema } from "../extension.ts";
import { type AskState, Poster, stateText } from "./state.ts";
import { AskCitation, COMMENTS, FIRST_TURN, STATE_FILE, turnName, withCitations } from "./turns.ts";

/** One comment of the exchange: the user's reply, or the poster's answer, a settle's closing one. */
const OldComment = Schema.Struct({
  by: Schema.Literals(["user", "poster"]),
  at: Schema.String,
  text: Schema.String,
  closing: Schema.optional(Schema.Literal(true)),
  citations: Schema.optional(Schema.Array(AskCitation)),
});
type OldComment = typeof OldComment.Type;

/** An ask as its record held it. `kept` is Pult's Markdown, its page; a named `file` is the poster's. */
const OldRecord = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[0-9a-z-]+$/)),
  title: Schema.String,
  poster: Poster,
  file: Schema.String,
  kept: Schema.Boolean,
  posted: Schema.String,
  replied: Schema.NullOr(Schema.String),
  snoozedUntil: Schema.NullOr(Schema.String),
  settled: Schema.NullOr(Schema.String),
  replies: Schema.optional(Schema.Array(Schema.String)),
  replyKey: Schema.optional(Schema.NullOr(Schema.String)),
  comments: Schema.optional(Schema.Array(OldComment)),
  /** The Markdown of a kept ask; a record from before it reads its page, while that holds only the text. */
  text: Schema.optional(Schema.String),
});
type OldRecord = typeof OldRecord.Type;
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(OldRecord));

/** A YAML frontmatter block opening a file, which a page would render as a rule and a heading; one never closed is kept. */
const LEADING_FRONTMATTER = /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** What the old code wrote in an ask's page after its head: each comment under its heading. */
const pageTail = (comments: ReadonlyArray<OldComment>) =>
  `\n\n${[
    "---",
    ...comments.map(
      ({ by, at, text, closing, citations }) =>
        `## ${by === "user" ? "User" : closing ? "Agent, settling" : "Agent"}, ${at.slice(0, 10)} ${at.slice(11, 16)} UTC\n\n${withCitations(text, citations ?? [])}`,
    ),
  ].join("\n\n")}\n`;

/** The head of an ask's page, its file's path line and any copy of its text, which may hold a `---` of its own; undefined for a page the old code would not have written. */
function pageHead(
  page: string,
  chip: string,
  comments: ReadonlyArray<OldComment>,
): string | undefined {
  const tail = pageTail(comments);
  if (!page.endsWith(tail)) return undefined;
  const head = page.slice(0, page.length - tail.length);
  return head === chip || head.startsWith(`${chip}\n\n`) ? head : undefined;
}

/**
 * Converts each record into a folder and answers how many. Every folder is written before anything is removed, as a
 * record may name another's page; each is renamed into place whole, so one there is done, perhaps with turns since.
 */
export const convertRecords = Effect.fn("Asks.convertRecords")(function* (
  records: string,
  asksFolder: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  /** The page Pult wrote for an ask. By its id, never by the record's path. */
  const pageOf = (id: string) => path.join(asksFolder, `${id}.md`);

  /**
   * A named file's first turn: its path, then its Markdown as it reads now; of another kind, the path
   * alone. One that cannot be read has its page's head, the last copy of its text, or with no
   * comments, and so no page, the path alone.
   */
  const contextHead = Effect.fn("Asks.contextHead")(function* ({
    id,
    file,
    comments = [],
  }: OldRecord) {
    const chip = `Context: \`${file}\``;
    if (!/\.(md|markdown)$/i.test(file)) return chip;
    const text = yield* fs
      .readFileString(file)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.as(
            Effect.logWarning("An ask's context file cannot be read.", { file, cause }),
            undefined,
          ),
        ),
      );
    if (text === undefined) {
      if (comments.length === 0) return chip;
      const head = pageHead(yield* fs.readFileString(pageOf(id)), chip, comments);
      return head ?? (yield* Effect.die(new Error(`The page of the ask ${id} is not its own.`)));
    }
    const body = text.replace(LEADING_FRONTMATTER, "").trim();
    return body === "" ? chip : `${chip}\n\n${body}`;
  });

  const firstTurn = Effect.fn("Asks.firstTurn")(function* (record: OldRecord) {
    if (!record.kept) return yield* contextHead(record);
    if (record.text !== undefined) return record.text;
    if ((record.comments ?? []).length > 0)
      return yield* Effect.die(
        new Error(`unreachable: the ask ${record.id} has comments and no text`),
      );
    return yield* fs.readFileString(pageOf(record.id));
  });

  /** When the ask was first posted, which no record says: its file's making, unless something in it is earlier. */
  const openedAt = Effect.fn("Asks.openedAt")(function* (file: string, record: OldRecord) {
    const { birthtime } = yield* fs.stat(file);
    const made =
      birthtime._tag === "Some" ? [DateTime.formatIso(DateTime.makeUnsafe(birthtime.value))] : [];
    const times = [...made, record.posted, ...(record.comments ?? []).map((each) => each.at)];
    return times.toSorted()[0] ?? record.posted;
  });

  const writeFolder = Effect.fn("Asks.writeFolder")(function* (file: string, record: OldRecord) {
    const place = path.join(asksFolder, `${record.id}.ask`);
    if (yield* fs.exists(place)) return;
    // Not an ask's name, so one a stop leaves here is no ask, and the next run writes it again.
    const beside = path.join(asksFolder, `${record.id}.converting`);
    yield* fs.remove(beside, { recursive: true, force: true });
    yield* fs.makeDirectory(path.join(beside, COMMENTS), { recursive: true });
    yield* fs.writeFileString(path.join(beside, FIRST_TURN), yield* firstTurn(record));
    for (const comment of record.comments ?? [])
      yield* fs.writeFileString(
        path.join(beside, COMMENTS, turnName(comment.at, comment.by)),
        withCitations(comment.text, comment.citations ?? []),
        { flag: "wx" },
      );
    const state: AskState = {
      title: record.title,
      poster: record.poster,
      waitingOn: record.replied === null ? "user" : "poster",
      opened: yield* openedAt(file, record),
      posted: record.posted,
      snoozedUntil: record.snoozedUntil,
      settled: record.settled,
      replies: record.replies ?? [],
      replyKey: record.replyKey ?? null,
    };
    yield* fs.writeFileString(path.join(beside, STATE_FILE), stateText(state));
    yield* fs.rename(beside, place);
  });

  /** `step`'s answer; undefined where it fails, logged, so one record holds up no other. */
  const orLeft = <A, E>(file: string, step: Effect.Effect<A, E>) =>
    step.pipe(
      Effect.catchCause((cause) =>
        Effect.as(
          Effect.logError("An ask from before its folder is not converted.", { file, cause }),
          undefined,
        ),
      ),
    );

  const names = yield* fs
    .readDirectory(records)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const written: Array<{ readonly file: string; readonly id: string }> = [];
  for (const name of names.filter((each) => each.endsWith(".json")).toSorted()) {
    const file = path.join(records, name);
    const id = yield* orLeft(
      file,
      Effect.gen(function* () {
        const record = yield* decodeRecord(yield* fs.readFileString(file));
        yield* writeFolder(file, record);
        return record.id;
      }),
    );
    if (id !== undefined) written.push({ file, id });
  }
  for (const { file, id } of written)
    yield* orLeft(
      file,
      Effect.andThen(fs.remove(pageOf(id), { force: true }), fs.remove(file, { force: true })),
    );
  return written.length;
});
