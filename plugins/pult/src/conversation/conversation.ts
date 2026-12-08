// A conversation (monore `pult/decisions`, `conversation-bundle`): `<name>.conversation/`, an empty
// `bundle.md` and messages, `<UTC time>-<author>.md`, each created exclusively and never edited, in
// file-name order; a message's front matter holds only its facts (its thread and that thread's
// environment, a once-only post's key). What changes is its adopter's; channels adopt it first.
import { DateTime, Effect, FileSystem, Path, Semaphore } from "../extension.ts";
import { quoted, readFrontMatter } from "../stars/record.ts";

export const CONVERSATION_SUFFIX = ".conversation";
const HEAD_FILE = "bundle.md";

/** An author: a person by username, or a Star as `<username>+<star>`, the tracker's spelling. */
const AUTHOR_PATTERN = /^[^/:\p{Cc}]+$/u;

const MESSAGE_NAME = /^(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})(\d{2})Z-([^/:\p{Cc}]+)\.md$/u;

/** A message as its file says it, its text read separately. */
export interface Message {
  /** Its file's absolute path. */
  readonly file: string;
  /** Its file's name, which orders it. */
  readonly name: string;
  /** When it was written, ISO 8601, to the second its name holds. */
  readonly at: string;
  readonly author: string;
  /** The thread that wrote it; null for a message no thread wrote. */
  readonly thread: string | null;
  /**
   * The environment of the thread that wrote it, whose ids mean something only there; null for a
   * message no thread wrote, and for one written before Pult recorded it.
   */
  readonly environment: string | null;
  /** The key of a post made once; null for one made with none. */
  readonly key: string | null;
}

/** A message's time and author, by its file's name; undefined for a file that is no message. */
export function parseMessageName(
  name: string,
): { readonly at: string; readonly author: string } | undefined {
  const match = MESSAGE_NAME.exec(name);
  if (match === null) return undefined;
  const [, day, hours, minutes, seconds, author] = match;
  return { at: `${day}T${hours}:${minutes}:${seconds}.000Z`, author: author! };
}

/** The file name of a message of `author` written at `at`, to the second. */
const messageName = (at: DateTime.Utc, author: string) =>
  `${DateTime.formatIso(at).slice(0, 19).replaceAll(":", "")}Z-${author}.md`;

/** A message's text: its facts as front matter, where it has any, then the text. */
function messageText(
  text: string,
  facts: { thread?: Writer | undefined; key?: string | undefined },
) {
  const lines = [
    ...(facts.key === undefined ? [] : [`key: ${quoted(facts.key)}`]),
    ...(facts.thread === undefined
      ? []
      : [`thread: ${quoted(facts.thread.id)}`, `environment: ${quoted(facts.thread.environment)}`]),
  ];
  const body = `${text.trim()}\n`;
  return lines.length === 0 ? body : `---\n${lines.join("\n")}\n---\n\n${body}`;
}

/** The thread that writes a message, by its id and its environment's, the id meaning something only there. */
export interface Writer {
  readonly id: string;
  readonly environment: string;
}

/** What a post appends. */
export interface Post {
  readonly author: string;
  readonly text: string;
  readonly thread?: Writer | undefined;
  /** A post made once: one with a key already there is that message, and nothing is written. */
  readonly key?: string | undefined;
}

export interface Conversations {
  /** The conversation's folder and its empty `bundle.md`, where they are not yet. */
  readonly ensure: (folder: string) => Effect.Effect<void, { readonly message: string }>;
  /**
   * Appends a message, its second passed on to the next while one of its name is there, or while its
   * name would not sort after `after`'s (a cursor's order, so no message lands behind one read); the
   * message with its key where one is.
   */
  readonly append: (
    folder: string,
    post: Post,
    after?: string,
  ) => Effect.Effect<Message, { readonly message: string }>;
  /** Its messages in order; none for a folder that is not there. */
  readonly list: (
    folder: string,
  ) => Effect.Effect<ReadonlyArray<Message>, { readonly message: string }>;
  /** A message's text, its front matter left out. */
  readonly text: (file: string) => Effect.Effect<string, { readonly message: string }>;
}

export const make = Effect.fn("Conversations.make")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // One append at a time, so a key is looked for and its message written with no other between.
  const appending = yield* Semaphore.make(1);

  const ensure: Conversations["ensure"] = Effect.fn("Conversations.ensure")(function* (folder) {
    if (!path.basename(folder).endsWith(CONVERSATION_SUFFIX))
      throw new Error(`unreachable: ${folder} is no conversation's folder`);
    yield* fs.makeDirectory(folder, { recursive: true });
    const head = path.join(folder, HEAD_FILE);
    if (!(yield* fs.exists(head))) yield* fs.writeFileString(head, "");
  });

  const read = (folder: string, name: string) =>
    Effect.map(fs.readFileString(path.join(folder, name)), (text) => {
      const fields = readFrontMatter(text)?.fields;
      return {
        thread: fields?.get("thread") ?? null,
        environment: fields?.get("environment") ?? null,
        key: fields?.get("key") ?? null,
      };
    });

  const list: Conversations["list"] = Effect.fn("Conversations.list")(function* (folder) {
    if (!(yield* fs.exists(folder))) return [];
    const names = (yield* fs.readDirectory(folder)).toSorted();
    return yield* Effect.forEach(
      names.flatMap((name) => {
        const parsed = parseMessageName(name);
        return parsed === undefined ? [] : [{ name, ...parsed }];
      }),
      (message) =>
        Effect.map(read(folder, message.name), (facts): Message => ({
          file: path.join(folder, message.name),
          ...message,
          ...facts,
        })),
      { concurrency: 8 },
    );
  });

  const append: Conversations["append"] = (folder, post, after) =>
    appending.withPermits(1)(
      Effect.gen(function* () {
        if (!AUTHOR_PATTERN.test(post.author))
          throw new Error(`unreachable: "${post.author}" is no author's spelling`);
        yield* ensure(folder);
        if (post.key !== undefined) {
          const made = (yield* list(folder)).find((message) => message.key === post.key);
          if (made !== undefined) return made;
        }
        // Written aside, under a name no message has, then linked to its own, which fails where that
        // name is taken: the message appears whole, to a watch of the folder too, and only once.
        const now = yield* DateTime.now;
        const aside = path.join(folder, `.${messageName(now, post.author)}.writing`);
        yield* fs.writeFileString(
          aside,
          messageText(post.text, { thread: post.thread, key: post.key }),
          { flag: "wx" },
        );
        return yield* Effect.gen(function* () {
          const floor = after === undefined ? undefined : parseMessageName(after);
          const start =
            floor === undefined ? now : DateTime.max(now, DateTime.makeUnsafe(floor.at));
          for (let at = start; ; at = DateTime.add(at, { seconds: 1 })) {
            const name = messageName(at, post.author);
            if (after !== undefined && name <= after) continue;
            const file = path.join(folder, name);
            const linked = yield* fs.link(aside, file).pipe(
              Effect.as(true),
              Effect.catchIf(
                (error) => error.reason._tag === "AlreadyExists",
                () => Effect.succeed(false),
              ),
            );
            if (linked)
              return {
                file,
                name,
                ...parseMessageName(name)!,
                thread: post.thread?.id ?? null,
                environment: post.thread?.environment ?? null,
                key: post.key ?? null,
              } satisfies Message;
          }
        }).pipe(Effect.ensuring(Effect.ignore(fs.remove(aside))));
      }),
    );

  const text: Conversations["text"] = (file) =>
    Effect.map(fs.readFileString(file), (written) => {
      const matter = readFrontMatter(written);
      return (matter === undefined ? written : matter.body).trim();
    });

  return { ensure, append, list, text } satisfies Conversations;
});

/** A Star's author, `<username>+<its name in lower case>`; undefined for a name an author cannot spell. */
export function starAuthor(username: string, starName: string): string | undefined {
  const name = starName.trim().toLowerCase();
  const author = `${username}+${name}`;
  return name === "" || !AUTHOR_PATTERN.test(author) ? undefined : author;
}
