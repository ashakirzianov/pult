// The asks: one folder per ask in the asks folder, a hidden project. A folder holds the ask's turns, each
// Markdown written once (`turns.ts`), what is not a turn in `state.yaml` (`state.ts`), and the user's
// attachments. A settled ask is kept; a plain thread's asks follow its thread, read when listing. On
// the extension contract (`../extension.ts`), the Stars reached through one port (`AskStars`).
import {
  DateTime,
  Effect,
  type ExtensionHost,
  FileSystem,
  Path,
  Schema,
  Semaphore,
  Stream,
  type Composed,
  type Thread,
  type ThreadMessage,
} from "../extension.ts";
import type { Channel } from "../stars/channels.ts";
import { caption, headerTitle } from "../stars/deliver.ts";
import { type AskState, parseState, Poster, stateText } from "./state.ts";
import {
  attachmentName,
  type Author,
  COMMENTS,
  FIRST_TURN,
  parseTurnName,
  type Reply,
  replyText,
  STATE_FILE,
  turnName,
  unheldKind,
} from "./turns.ts";

export type { Poster } from "./state.ts";

/** A refusal, on the wire as upstream's `OrchestratorMcpFailure`: agents read its `code` and `message`. */
export class AskRefused extends Schema.TaggedError<AskRefused>()("OrchestratorMcpFailure", {
  code: Schema.Literals(["invalid_request", "orchestration_error", "capability_denied"]),
  message: Schema.String,
}) {}

/** What asks need of the Stars, two features of one plugin: the port Stars implement (`stars/forAsks.ts`). */
export interface AskStars {
  /** The asks folder, a folder in it per ask, whose project Stars hide. */
  readonly asksFolder: string;
  /** The Star and channel whose conversation the thread is; undefined for any other thread. */
  readonly posterOf: (
    threadId: string,
  ) => Effect.Effect<
    { readonly star: string; readonly channel: Channel } | undefined,
    { readonly message: string }
  >;
  /** A message of Pult's into the channel, once per `key`; "gone" for a Star that is no more. */
  readonly tell: (tell: {
    readonly star: string;
    readonly channel: Channel;
    readonly text: string;
    readonly from: Required<NonNullable<ThreadMessage["header"]>>;
    readonly key: string;
  }) => Effect.Effect<"told" | "gone", { readonly message: string }>;
  /** The user's turn into the channel, its text alone, `deliver`'s user sender. */
  readonly reply: (reply: {
    readonly star: string;
    readonly channel: Channel;
    readonly text: string;
    readonly from: Required<NonNullable<ThreadMessage["header"]>>;
    readonly key: string;
  }) => Effect.Effect<void, { readonly message: string }>;
  /** The file a composer's attachment was uploaded to; undefined for one removed or expired. */
  readonly upload: (
    attachment: Composed["attachments"][number],
  ) => Effect.Effect<string | undefined, { readonly message: string }>;
  /** Whether the reader draws the file's path, from the root and in inline code, as a chip that opens it. */
  readonly opensAsChip: (file: string) => boolean;
  /** The Star's project, which its asks' reply boxes keep their drafts in; undefined for a Star that is no more. */
  readonly projectOf: (
    star: string,
  ) => Effect.Effect<string | undefined, { readonly message: string }>;
}

const ASK_STATUSES = ["posted", "replied", "snoozed", "settled"] as const;
export type AskStatus = (typeof ASK_STATUSES)[number];

/** An ask as the tools serve it: `settled` is its own settle, else its thread's. */
export const Ask = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: Schema.Literals(ASK_STATUSES),
  folder: Schema.String,
  poster: Poster,
  posted: Schema.String,
  replied: Schema.NullOr(Schema.String),
  snoozedUntil: Schema.NullOr(Schema.String),
  settled: Schema.NullOr(Schema.String),
  replies: Schema.Array(Schema.String),
});
export type Ask = typeof Ask.Type;

/** A turn as its page shows it: its file, by its path from the root, who wrote it and when. */
export interface Turn {
  readonly file: string;
  readonly by: Author;
  readonly at: string;
}

/**
 * An ask as the plugin holds it, beside what the tools serve: its turns, in order; who it waits on
 * once awake and un-settled, which `replied` cannot say of one answered before turns were kept; and
 * whether its thread is settled, which holds it settled whatever its own settle.
 */
export type HeldAsk = Ask & {
  readonly waitingOn: AskState["waitingOn"];
  readonly turns: ReadonlyArray<Turn>;
  readonly threadSettled: boolean;
};

/**
 * The header the user's turn is delivered under (`messageHeader.ts`): its line names the ask's
 * folder and, for a Star's, its posting channel, as the settle notice does (Anton's ruling, 2026-11-21).
 */
const replyHeader = (ask: Pick<Ask, "id" | "title" | "folder" | "poster">) => ({
  line: `[In reply to your ask ${ask.id} "${headerTitle(ask.title)}", its turns in ${ask.folder}${"star" in ask.poster ? `, to your channel ${ask.poster.channel}` : ""}]`,
  caption: {
    reply: true,
    lead: "Reply to the ask",
    name: headerTitle(ask.title),
    open: { row: ask.id },
    note: null,
  },
});

/** What the user's settle tells the poster, below the delivery's line (`settleNotice`). */
const settleText = (replied: boolean) =>
  `The user settled this ask ${replied ? "after commenting on it" : "without commenting on it"}. \`pult_ask\` with its id reopens it.`;

/** What the poster is told when the run that received the user's turn left the ask unanswered (`pult/decisions`, `ask-reply-unanswered`). */
const UNANSWERED_TEXT =
  "The run that received the user's turn on this ask ended with the ask neither answered nor settled, so the user still sees it as being worked on. If the turn needs an answer, call `pult_ask` with its `id` and your answer as `text`; if nothing is left to ask, settle it with `pult_ask_settle`. Pult tells you once per turn of the user's.";

/** The first non-empty line with its leading `#`s dropped, its whitespace one space; `fallback` where that leaves nothing. */
function contextTitle(text: string, fallback: string): string {
  const line = text.split(/\r?\n/).find((each) => each.trim() !== "");
  return oneLine(line?.trim().replace(/^#+/, "") ?? "") || fallback;
}

const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();

/**
 * The id of an ask first titled `title`, before `-2` and on where it is taken: the title's slug, at
 * most 40 characters, cut at a word where it has one to cut at, or `ask` for none.
 */
function askId(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length <= 40) return slug || "ask";
  // The character past the cut counts: a hyphen there ends a whole word.
  const cut = slug.lastIndexOf("-", 40);
  return slug.slice(0, cut === -1 ? 40 : cut);
}

/** An ask's folder in the asks folder, by its id; ids are lower case, so a case-insensitive disk finds none by another case. */
const ASK_FOLDER = /^([0-9a-z-]+)\.ask$/;

const refused = (message: string) => new AskRefused({ code: "invalid_request", message });

const MAX_REPLIES = 4;
const MAX_REPLY_LENGTH = 200;

/** A post's reply options, trimmed, or what rule they break, in the words of the refusal. */
function checkReplies(replies: ReadonlyArray<string>): ReadonlyArray<string> | { broken: string } {
  if (replies.length < 1 || replies.length > MAX_REPLIES)
    return {
      broken: `\`replies\` holds ${replies.length} options: pass 1 to ${MAX_REPLIES}, or leave it out.`,
    };
  const trimmed = replies.map((reply) => reply.trim());
  for (const [index, reply] of replies.entries()) {
    const option = `\`replies\` option ${index + 1}`;
    const text = trimmed[index] ?? "";
    if (text === "") return { broken: `${option} is empty.` };
    if (/[\n\r\v\f\u0085\u2028\u2029]/u.test(reply))
      return { broken: `${option} has a line break: each is a single line.` };
    const length = [...reply].length;
    if (length > MAX_REPLY_LENGTH)
      return { broken: `${option} is ${length} characters: at most ${MAX_REPLY_LENGTH}.` };
    const first = trimmed.indexOf(text);
    if (first < index) return { broken: `${option} repeats option ${first + 1}.` };
  }
  return trimmed;
}

const MAX_TEXT_LENGTH = 120000;

/** A closing turn's rule it breaks, in the words of the refusal; undefined for none. */
function brokenClosing(text: string): string | undefined {
  if (text.trim() === "") return "`text` is empty: write your closing turn, or leave it out.";
  if (text.length > MAX_TEXT_LENGTH)
    return `\`text\` is ${text.length} characters: at most ${MAX_TEXT_LENGTH}; put the long part in a file and name it by its path.`;
  return undefined;
}

const unknownAsk = (id: string) =>
  refused(
    `No ask has the id "${id}" on this server: it was never posted here, or it went with its thread, archived or deleted.`,
  );

export class AsksError extends Schema.TaggedError<AsksError>()("AsksError", {
  operation: Schema.Literals(["read", "write", "tell", "reply"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.operation === "tell"
      ? "Pult could not tell the poster of the settle, so the ask is not settled."
      : this.operation === "reply"
        ? `Pult could not send the reply: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}`
        : `Pult could not ${this.operation} the asks.`;
  }
}

/** A post: the poster's turn on its own ask of `id`, else the first turn of a new one. */
export interface PostInput {
  readonly text: string;
  readonly title?: string | undefined;
  readonly id?: string | undefined;
  readonly replies?: ReadonlyArray<string> | undefined;
}

export interface ListFilter {
  readonly star?: string | undefined;
  readonly channel?: Channel | undefined;
  readonly thread?: string | undefined;
  readonly settled: boolean;
}

export type Action =
  | { readonly kind: "snooze"; readonly until: string | null }
  | { readonly kind: "settle" }
  | { readonly kind: "unsettle" };

export interface Asks {
  /** `pult_ask`, as `poster`. */
  readonly post: (
    poster: Poster,
    input: PostInput,
  ) => Effect.Effect<
    { readonly id: string; readonly status: "posted"; readonly folder: string },
    AskRefused
  >;
  /** `pult_ask_settle`: the poster's own, silently, with its closing turn; `mine` says whether an ask's poster is the caller. */
  readonly settleOwn: (
    id: string,
    mine: (poster: Poster) => boolean,
    closing: string | undefined,
  ) => Effect.Effect<{ readonly id: string; readonly status: "settled" }, AskRefused>;
  /** The asks; the settled ones are read only with `settled`. */
  readonly list: (filter: ListFilter) => Effect.Effect<ReadonlyArray<HeldAsk>, AsksError>;
  /** The ask of `id` as `list` serves it; undefined for an id of no ask, or of one gone. */
  readonly get: (id: string) => Effect.Effect<HeldAsk | undefined, AsksError>;
  /**
   * The user's turn from the ask's page, whose last turn shown was the file `last`: delivered to the
   * poster, it un-settles the ask and wakes it, then waits on the poster, or on the user where a
   * turn of the poster's came after `last`. The ask as it leaves it; undefined for an unknown ask.
   */
  readonly reply: (
    id: string,
    last: string,
    reply: Reply,
  ) => Effect.Effect<HeldAsk | undefined, AsksError>;
  /** The page's actions; undefined for an unknown ask, a string for one refused. The user's settle tells the poster. */
  readonly act: (
    id: string,
    action: Action,
  ) => Effect.Effect<HeldAsk | undefined | { readonly refused: string }, AsksError>;
}

const iso = (at: DateTime.DateTime) => DateTime.formatIso(at);
const millis = (at: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(at));

export const make = Effect.fn("Asks.make")(function* (host: ExtensionHost, stars: AskStars) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = yield* Semaphore.make(1);

  const asksFolder = stars.asksFolder;
  const folderOf = (id: string) => path.join(asksFolder, `${id}.ask`);

  // The records from before the folders were converted by 0.0.42 alone; one left here is an ask the user no longer sees.
  const records = (yield* fs
    .readDirectory(path.join(host.dataDir, "asks"))
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).filter((name) =>
    name.endsWith(".json"),
  ).length;
  if (records > 0)
    yield* Effect.logError(
      "Asks from before their folders are left unconverted: start Pult 0.0.42 on this home first.",
      { records },
    );
  const failed = (operation: AsksError["operation"]) => (cause: unknown) =>
    new AsksError({ operation, cause });
  const unavailable = (error: { readonly message: string }) =>
    new AskRefused({ code: "orchestration_error", message: error.message });

  /** The asks whose own settle is in, as last read or written: a listing of the open ones leaves them unread. */
  const settledIds = new Set<string>();
  const noteSettled = (id: string, state: AskState) =>
    void (state.settled === null ? settledIds.delete(id) : settledIds.add(id));

  const writeState = Effect.fn("Asks.writeState")(
    function* (id: string, state: AskState) {
      yield* fs.writeFileString(path.join(folderOf(id), STATE_FILE), stateText(state));
      noteSettled(id, state);
    },
    Effect.mapError(failed("write")),
  );

  /** Writes a turn's file, which must not exist: a turn is never changed, and two of one author in one second fail. */
  const writeTurn = Effect.fn("Asks.writeTurn")(
    function* (id: string, name: string, text: string) {
      const file = path.join(folderOf(id), name);
      yield* fs.writeFileString(file, text, { flag: "wx" });
      return file;
    },
    Effect.mapError(failed("write")),
  );
  const writeLaterTurn = (id: string, at: string, by: Author, text: string) =>
    writeTurn(id, path.join(COMMENTS, turnName(at, by)), text);

  const turnsOf = Effect.fn("Asks.turnsOf")(function* (id: string, state: AskState) {
    const comments = path.join(folderOf(id), COMMENTS);
    const names = (yield* fs.readDirectory(comments)).toSorted();
    return [
      { file: path.join(folderOf(id), FIRST_TURN), by: "poster", at: state.opened },
      ...names.flatMap((name): ReadonlyArray<Turn> => {
        const turn = parseTurnName(name);
        return turn === undefined ? [] : [{ file: path.join(comments, name), ...turn }];
      }),
    ] satisfies ReadonlyArray<Turn>;
  });

  /** What a thread poster's thread says of its asks: gone once archived or deleted, else settled since when. */
  const threadState = (thread: Thread | null) =>
    thread === null || thread.deletedAt !== null || thread.archivedAt !== null
      ? ("gone" as const)
      : { settled: thread.settledAt };

  /** An ask as served now, or undefined where its thread is archived or deleted. */
  const served = Effect.fn("Asks.served")(function* (id: string, state: AskState, now: number) {
    const thread =
      "thread" in state.poster
        ? threadState(yield* host.threads.get(state.poster.thread))
        : { settled: null };
    if (thread === "gone") return undefined;
    const settled =
      state.settled === null || thread.settled === null
        ? (state.settled ?? thread.settled)
        : state.settled > thread.settled
          ? state.settled
          : thread.settled;
    const status: AskStatus =
      settled !== null
        ? "settled"
        : state.snoozedUntil !== null && millis(state.snoozedUntil) > now
          ? "snoozed"
          : state.waitingOn === "poster"
            ? "replied"
            : "posted";
    const turns = yield* turnsOf(id, state);
    return {
      id,
      title: state.title,
      status,
      folder: folderOf(id),
      poster: state.poster,
      posted: state.posted,
      replied:
        state.waitingOn === "poster"
          ? (turns.findLast((turn) => turn.by === "user")?.at ?? null)
          : null,
      snoozedUntil: state.snoozedUntil,
      settled,
      replies: state.replies,
      waitingOn: state.waitingOn,
      turns,
      threadSettled: thread.settled !== null,
    } satisfies HeldAsk;
  });

  /** One ask's state with the ask as served, its folder removed where it is gone; undefined for a state that cannot be read, logged and left. */
  const loadFolder = Effect.fn("Asks.loadFolder")(function* (id: string, now: number) {
    const file = path.join(folderOf(id), STATE_FILE);
    const state = yield* fs.readFileString(file).pipe(
      Effect.flatMap(parseState),
      Effect.catchCause((cause) =>
        Effect.as(Effect.logWarning("An ask's state cannot be read.", { file, cause }), undefined),
      ),
    );
    if (state === undefined) return undefined;
    noteSettled(id, state);
    const ask = yield* served(id, state, now);
    if (ask === undefined) {
      yield* fs.remove(folderOf(id), { recursive: true, force: true });
      settledIds.delete(id);
      return undefined;
    }
    return { state, ask };
  });

  /** Every ask's state with the ask as served, the gone ones removed, those with a settle of their own only with `settled`. Under the lock. */
  const load = Effect.fn("Asks.load")(
    function* (settled: boolean) {
      if (!(yield* fs.exists(asksFolder))) return [];
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const ids = (yield* fs.readDirectory(asksFolder))
        .flatMap((name) => ASK_FOLDER.exec(name)?.[1] ?? [])
        .filter((id) => settled || !settledIds.has(id));
      // Eight at a time, as `Stars.find` reads the records, so a load does not grow one read at a time with the asks.
      const loaded = yield* Effect.forEach(ids.toSorted(), (id) => loadFolder(id, now), {
        concurrency: 8,
      });
      return loaded.filter((each) => each !== undefined);
    },
    Effect.mapError(failed("read")),
  );

  /** The one ask of `id`, as `load` finds it; undefined for an id of none. Under the lock. */
  const loadOne = Effect.fn("Asks.loadOne")(
    function* (id: string) {
      // An id names its folder, so one that is no plain name is no ask's.
      if (!ASK_FOLDER.test(`${id}.ask`) || !(yield* fs.exists(folderOf(id)))) return undefined;
      return yield* loadFolder(id, DateTime.toEpochMillis(yield* DateTime.now));
    },
    Effect.mapError(failed("read")),
  );

  const byPosted = (left: Ask, right: Ask) =>
    left.posted.localeCompare(right.posted) || left.id.localeCompare(right.id);

  /** The asks folder, registered as a project where it is not yet. */
  const keepFolder = Effect.gen(function* () {
    yield* fs.makeDirectory(asksFolder, { recursive: true });
    const registered = (yield* host.projects.list()).some(
      (project) =>
        project.archivedAt === null && path.resolve(project.workspaceRoot) === asksFolder,
    );
    if (!registered) yield* host.projects.create({ title: "Asks", workspaceRoot: asksFolder });
  }).pipe(Effect.mapError(failed("write")));

  /** A new ask's folder, its state written last: one without is no ask. */
  const open = Effect.fn("Asks.open")(
    function* (text: string, state: AskState) {
      yield* keepFolder;
      const slug = askId(state.title);
      let id = slug;
      for (let next = 2; yield* fs.exists(folderOf(id)); next++) id = `${slug}-${next}`;
      yield* fs.makeDirectory(folderOf(id));
      yield* fs.makeDirectory(path.join(folderOf(id), COMMENTS));
      yield* writeTurn(id, FIRST_TURN, text);
      yield* writeState(id, state);
      return id;
    },
    Effect.mapError((error) => (error._tag === "AsksError" ? error : failed("write")(error))),
  );

  const samePoster = (left: Poster, right: Poster) =>
    "star" in left
      ? "star" in right && left.star === right.star
      : "thread" in right && left.thread === right.thread;

  const post: Asks["post"] = (poster, input) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        if (input.text.trim() === "") return yield* refused("`text` is empty: write what you ask.");
        const title = input.title === undefined ? undefined : oneLine(input.title);
        if (title === "")
          return yield* refused("`title` is empty: write one line, or leave it out.");
        const replies = input.replies === undefined ? [] : checkReplies(input.replies);
        if ("broken" in replies) return yield* refused(replies.broken);
        const now = iso(yield* DateTime.now);
        const asked = {
          // A Star's ask is answered where it was asked last.
          poster,
          waitingOn: "user",
          posted: now,
          snoozedUntil: null,
          settled: null,
          replies,
          replyKey: null,
        } as const;
        if (input.id === undefined) {
          const id = yield* open(input.text, {
            ...asked,
            title: title ?? contextTitle(input.text, "Ask"),
            opened: now,
          }).pipe(Effect.mapError(unavailable));
          return { id, status: "posted" as const, folder: folderOf(id) };
        }
        const { id } = input;
        const found = yield* loadOne(id).pipe(Effect.mapError(unavailable));
        if (found === undefined) return yield* unknownAsk(id);
        const { state } = found;
        if (!samePoster(state.poster, poster))
          return yield* refused(
            `The ask "${id}" is not yours: you may add a turn only to your own.`,
          );
        yield* writeLaterTurn(id, now, "poster", input.text).pipe(
          Effect.andThen(writeState(id, { ...state, ...asked, title: title ?? state.title })),
          Effect.mapError(unavailable),
        );
        return { id, status: "posted" as const, folder: folderOf(id) };
      }),
    );

  const settleOwn: Asks["settleOwn"] = (id, mine, closing) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const broken = closing === undefined ? undefined : brokenClosing(closing);
        if (broken !== undefined) return yield* refused(broken);
        const found = yield* loadOne(id).pipe(Effect.mapError(unavailable));
        if (found === undefined) return yield* unknownAsk(id);
        const { state } = found;
        if (!mine(state.poster))
          return yield* refused(`The ask "${id}" is not yours: you may settle only your own.`);
        // Its own settle: one of its thread's still takes the poster's closing turn.
        if (closing !== undefined && state.settled !== null)
          return yield* refused(
            `The ask "${id}" is already settled, so it takes no closing \`text\`: reopen it with \`pult_ask\`, its \`id\` and a \`text\`, if the user should read more.`,
          );
        const now = iso(yield* DateTime.now);
        // A closing turn is the poster's latest: it takes the chips and leaves the user's turn answered.
        if (closing !== undefined)
          yield* writeLaterTurn(id, now, "poster", closing).pipe(
            Effect.andThen(
              writeState(id, {
                ...state,
                waitingOn: "user",
                posted: now,
                settled: now,
                replies: [],
                replyKey: null,
              }),
            ),
            Effect.mapError(unavailable),
          );
        else if (state.settled === null)
          yield* writeState(id, { ...state, settled: now }).pipe(Effect.mapError(unavailable));
        return { id, status: "settled" as const };
      }),
    );

  const list: Asks["list"] = (filter) =>
    lock
      .withPermits(1)(load(filter.settled))
      .pipe(
        Effect.map((all) =>
          all
            .map((each) => each.ask)
            .filter(
              ({ poster, status }) =>
                // One settled only because its thread is has been read all the same.
                (filter.settled || status !== "settled") &&
                (filter.thread === undefined ||
                  ("thread" in poster && poster.thread === filter.thread)) &&
                (filter.star === undefined || ("star" in poster && poster.star === filter.star)) &&
                (filter.channel === undefined ||
                  ("star" in poster && poster.channel === filter.channel)),
            )
            .toSorted(byPosted),
        ),
      );

  /** The ask of `id` as served. Under the lock. */
  const servedOne = (id: string) => Effect.map(loadOne(id), (found) => found?.ask);

  const get: Asks["get"] = (id) => lock.withPermits(1)(servedOne(id));

  /** Tells the poster a notice of Pult's about its ask, once per `key`: a retry after a failure tells it again, a repeat replays. */
  const tellPoster = Effect.fn("Asks.tellPoster")(function* (ask: Ask, text: string, key: string) {
    const about = `Pult, about your ask ${ask.id} "${headerTitle(ask.title)}"`;
    const notice = caption("From Pult, about the ask", headerTitle(ask.title), { row: ask.id });
    if ("star" in ask.poster) {
      const told = yield* stars.tell({
        star: ask.poster.star,
        channel: ask.poster.channel,
        text,
        // `[From <from>, to your channel <to>]`, the notice's line.
        from: { line: about, caption: notice },
        key,
      });
      if (told === "gone")
        yield* Effect.logWarning("An ask's Star is gone: Pult's notice is told to no one.", {
          askId: ask.id,
          starId: ask.poster.star,
          key,
        });
      return;
    }
    if ((yield* host.threads.get(ask.poster.thread)) === null) return;
    yield* host.threads.send({
      threadId: ask.poster.thread,
      key,
      header: { line: `[From ${about}]`, caption: notice },
      text,
    });
  });

  /** Tells the poster of the user's settle, once per posting and turn of the user's since: a turn un-settles it. */
  const tellSettled = (ask: Ask, state: AskState) =>
    tellPoster(
      ask,
      settleText(state.waitingOn === "poster"),
      `ask-settled:${ask.id}:${ask.posted}${state.replyKey === null ? "" : `:${state.replyKey}`}`,
    );

  const act: Asks["act"] = Effect.fn("Asks.act")(function* (id, action) {
    // Told before it is written, so a notice that fails fails the settle, to be tried again.
    const before = action.kind === "settle" ? yield* lock.withPermits(1)(loadOne(id)) : undefined;
    if (action.kind === "settle") {
      if (before === undefined) return undefined;
      if (before.ask.status !== "settled")
        yield* tellSettled(before.ask, before.state).pipe(Effect.mapError(failed("tell")));
    }
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const found = yield* loadOne(id);
        if (found === undefined) return undefined;
        const { state, ask } = found;
        // Its thread's settle is the thread's to undo.
        if (action.kind === "unsettle" && state.settled === null && ask.settled !== null)
          return {
            refused: "The ask reads as settled because its thread is: un-settle the thread.",
          };
        if (action.kind === "settle") {
          // Its poster may have settled it meanwhile, with a closing turn.
          if (ask.status === "settled") return ask;
          // Asked again while its poster was told, so the settle is of a posting gone by.
          if (state.posted !== before?.state.posted)
            return {
              refused:
                "The ask was asked again as you settled it, so it is not settled: settle it again if you mean the ask as asked now.",
            };
        }
        yield* writeState(
          id,
          action.kind === "snooze"
            ? { ...state, snoozedUntil: action.until }
            : action.kind === "unsettle"
              ? { ...state, settled: null }
              : { ...state, settled: iso(yield* DateTime.now) },
        );
        return yield* servedOne(id);
      }),
    );
  });

  /** Saves the upload at the top of the ask's folder, as `name` or, where that is taken, with `-2` and on before its extension; noted in `written` before its first byte. */
  const saveAttachment = Effect.fn("Asks.saveAttachment")(
    function* (id: string, upload: string, name: string, written: Array<string>) {
      const extension = path.extname(name);
      const stem = path.basename(name, extension);
      let file = path.join(folderOf(id), name);
      for (let next = 2; yield* fs.exists(file); next++)
        file = path.join(folderOf(id), `${stem}-${next}${extension}`);
      written.push(file);
      yield* fs.copyFile(upload, file);
      return file;
    },
    Effect.mapError(failed("reply")),
  );

  const reply: Asks["reply"] = Effect.fn("Asks.reply")(
    function* (id, last, sent) {
      const unheld = unheldKind(sent);
      if (unheld !== undefined)
        return yield* failed("reply")(
          new Error(`todo: a "${unheld}" in a turn, which holds text, citations and attachments`),
        );
      // oxlint-disable-next-line effecttsgo/crypto-random-uuid-in-effect -- an extension's entry carries no `SecureRandom`.
      const key = `ask-reply:${id}:${crypto.randomUUID()}`;
      /** What the turn wrote, taken back if it is not delivered. */
      const written: Array<string> = [];
      const delivered = yield* Effect.gen(function* () {
        // Written first, so a turn the disk or the second refuses is never delivered.
        const turn = yield* lock.withPermits(1)(
          Effect.gen(function* () {
            const found = yield* loadOne(id);
            if (found === undefined) return undefined;
            const { ask } = found;
            if (!ask.turns.some((each) => each.file === last))
              return yield* failed("reply")(
                new Error(`the page showed ${last} last, which is no turn of this ask.`),
              );
            const files = new Map<string, string>();
            for (const attachment of sent.attachments) {
              const upload = yield* stars.upload(attachment).pipe(Effect.mapError(failed("reply")));
              if (upload === undefined)
                return yield* failed("reply")(
                  new Error(`the attachment "${attachment.name}" was removed or has expired.`),
                );
              files.set(
                attachment.id,
                yield* saveAttachment(id, upload, attachmentName(attachment.name), written),
              );
            }
            // A path relative to the folder the page cites from, read as the turn's where it names one.
            const text = replyText(sent, files, stars.opensAsChip, (file) =>
              path.isAbsolute(file)
                ? file
                : (ask.turns.find((each) => each.file.endsWith(`${path.sep}${file}`))?.file ??
                  file),
            );
            written.push(yield* writeLaterTurn(id, iso(yield* DateTime.now), "user", text));
            return { ask, text };
          }),
        );
        if (turn === undefined) return false;
        const { poster } = turn.ask;
        const from = replyHeader(turn.ask);
        yield* (
          "star" in poster
            ? stars.reply({ ...poster, text: turn.text, from, key })
            : host.threads.send({
                threadId: poster.thread,
                key,
                header: from,
                composed: {
                  text: turn.text,
                  attachments: [],
                  model: null,
                  runtimeMode: null,
                  interactionMode: null,
                },
              })
        ).pipe(Effect.mapError(failed("reply")));
        return true;
      }).pipe(
        Effect.onError(() =>
          Effect.forEach(written, (file) => fs.remove(file, { force: true }), {
            discard: true,
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("What an undelivered turn wrote could not be removed.", {
                written,
                cause,
              }),
            ),
          ),
        ),
      );
      if (!delivered) return undefined;
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const found = yield* loadOne(id);
          if (found === undefined) return undefined;
          const { turns } = found.ask;
          // Read with the state it changes, so a turn of the poster's during the delivery counts too.
          const crossed =
            turns.findLastIndex((each) => each.by === "poster") >
            turns.findIndex((each) => each.file === last);
          yield* writeState(id, {
            ...found.state,
            waitingOn: crossed ? "user" : "poster",
            snoozedUntil: null,
            settled: null,
            replyKey: key,
          });
          return yield* servedOne(id);
        }),
      );
    },
    // A page gone as it sends does not part a turn from its delivery or its state.
    Effect.uninterruptible,
  );

  // The run a turn started ended, the ask still waiting on its poster, who is told, once per turn.
  // A turn's message id carries its key, `<name>:<key>` into a thread, `deliver`'s
  // `pult:star-message:<star>:<key>:<path>` into a Star's channel.
  const tellUnanswered = Effect.fn("Asks.tellUnanswered")(function* (messageId: string) {
    const found = (yield* lock.withPermits(1)(load(false))).find(
      ({ state, ask }) =>
        state.replyKey !== null &&
        messageId.includes(`:${state.replyKey}`) &&
        ask.status === "replied",
    );
    if (found === undefined) return;
    yield* tellPoster(found.ask, UNANSWERED_TEXT, `ask-unanswered:${found.state.replyKey}`);
  });
  yield* Effect.forkScoped(
    Stream.runForEach(host.threadEvents, (event) =>
      // Only a turn's message names an ask's reply key.
      event._tag === "run-completed" && event.messageId.includes(":ask-reply:")
        ? tellUnanswered(event.messageId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Pult could not tell a poster its ask's turn went unanswered.", {
                messageId: event.messageId,
                cause,
              }),
            ),
          )
        : Effect.void,
    ),
  );

  return { post, settleOwn, list, get, reply, act } satisfies Asks;
});
