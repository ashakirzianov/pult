// The channels (monore `pult/decisions`, `channels`): `<slug>.channel/` beside the asks folder,
// outside any Star, its head `bundle.md` holding its title, description and state (the user's read
// mark) in its front matter, beside one conversation, `messages.conversation/` (`../conversation/`).
// A post to a slug with no folder creates the channel.
import { DateTime, Effect, FileSystem, Path, Semaphore } from "../extension.ts";
import {
  type Conversations,
  CONVERSATION_SUFFIX,
  type Message,
  type Post,
} from "../conversation/conversation.ts";
import { CHANNEL_PATTERN } from "../stars/channels.ts";
import { entry, frontMatter, quoted } from "../stars/record.ts";

const CHANNEL_SUFFIX = ".channel";
const HEAD_FILE = "bundle.md";
const MESSAGES = `messages${CONVERSATION_SUFFIX}`;

/** The channels folder, a folder in it per channel: beside the Stars directory, as the asks folder is. */
export const channelsFolderOf = (starsDirectory: string, path: Path.Path) =>
  path.join(path.dirname(starsDirectory), "channels");

/** A channel's slug, the Star channels' rule: lowercase letters, digits and hyphens, up to 51 characters. */
export const SLUG_PATTERN = CHANNEL_PATTERN;

/** A channel as its head and its conversation say it. */
export interface Channel {
  readonly slug: string;
  readonly folder: string;
  /** Its conversation's folder, which also holds the files its messages attach. */
  readonly messagesFolder: string;
  readonly title: string;
  readonly description: string | null;
  /** The name of the last message the user has looked at; null before their first look. */
  readonly read: string | null;
  readonly messages: ReadonlyArray<Message>;
}

/**
 * Whether a message is due: dated no more than a minute ahead of `now`. One dated later, a clock
 * ahead's, is told and floors later posts only once due, so it pushes no later name into the future.
 */
export const isDue = (message: Pick<Message, "at">, now: DateTime.Utc) =>
  DateTime.toEpochMillis(DateTime.makeUnsafe(message.at)) <= DateTime.toEpochMillis(now) + 60_000;

/** Whether a message newer than the user's last look is there. */
export const unread = (channel: Channel) => {
  const last = channel.messages.at(-1);
  return last !== undefined && (channel.read === null || last.name > channel.read);
};

/** The head's fields Pult writes, in this order; any other line is kept as it is. */
const HEAD_KEYS = ["title", "description", "read"] as const;
type HeadFields = { readonly [Key in (typeof HEAD_KEYS)[number]]: string | null };

const parseHead = (text: string): HeadFields => {
  const fields = new Map(
    (frontMatter(text)?.lines ?? []).flatMap((line) => {
      const parsed = entry(line);
      return parsed === undefined ? [] : [[parsed.key, parsed.value] as const];
    }),
  );
  return {
    title: fields.get("title") ?? null,
    description: fields.get("description") ?? null,
    read: fields.get("read") ?? null,
  };
};

/** The head's text with `fields` written, each in its line's place or after the rest, a null one's line left out, the rest of its front matter and its body kept. */
const headText = (text: string, fields: HeadFields) => {
  const matter = frontMatter(text);
  const line = (key: (typeof HEAD_KEYS)[number]) => {
    const value = fields[key];
    return value === null ? [] : [`${key}: ${quoted(value)}`];
  };
  const placed = new Set<string>();
  const lines = (matter?.lines ?? []).flatMap((each) => {
    const key = entry(each)?.key;
    const ours = HEAD_KEYS.find((head) => head === key);
    if (ours === undefined) return [each];
    if (placed.has(ours)) return [];
    placed.add(ours);
    return line(ours);
  });
  const added = HEAD_KEYS.filter((key) => !placed.has(key)).flatMap(line);
  const body = matter === undefined ? text : text.slice(matter.bodyStart);
  return `---\n${[...lines, ...added].join("\n")}\n---\n${body}`;
};

export interface Channels {
  readonly folder: string;
  /** Every channel, by slug. */
  readonly list: Effect.Effect<ReadonlyArray<Channel>, { readonly message: string }>;
  /** The channel of `slug`; undefined for one with no folder. */
  readonly get: (slug: string) => Effect.Effect<Channel | undefined, { readonly message: string }>;
  /** Makes the channel, with no message, where it has no folder: a new Star's `main`. */
  readonly ensure: (slug: string) => Effect.Effect<void, { readonly message: string }>;
  /** Appends a message to the channel, created where it has no folder; the channel and the message. */
  readonly post: (
    slug: string,
    post: Post,
  ) => Effect.Effect<
    { readonly channel: Channel; readonly message: Message },
    { readonly message: string }
  >;
  /** The user has looked at the channel up to the message `name`: its read mark moves there, and never back. */
  readonly markRead: (
    slug: string,
    name: string,
  ) => Effect.Effect<Channel | undefined, { readonly message: string }>;
}

export const make = Effect.fn("Channels.make")(function* (
  folder: string,
  conversations: Conversations,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // A head is read and written with no other write between.
  const heads = yield* Semaphore.make(1);
  // One post at a time, each named after the newest message there.
  const posting = yield* Semaphore.make(1);
  const folderOf = (slug: string) => path.join(folder, `${slug}${CHANNEL_SUFFIX}`);
  const headOf = (slug: string) => path.join(folderOf(slug), HEAD_FILE);

  const read = Effect.fn("Channels.read")(function* (slug: string) {
    const head = parseHead(yield* fs.readFileString(headOf(slug)));
    const messagesFolder = path.join(folderOf(slug), MESSAGES);
    return {
      slug,
      folder: folderOf(slug),
      messagesFolder,
      title: head.title ?? slug,
      description: head.description,
      read: head.read,
      messages: yield* conversations.list(messagesFolder),
    } satisfies Channel;
  });

  const get: Channels["get"] = Effect.fn("Channels.get")(function* (slug) {
    if (!SLUG_PATTERN.test(slug) || !(yield* fs.exists(headOf(slug)))) return undefined;
    return yield* read(slug);
  });

  const list: Channels["list"] = Effect.gen(function* () {
    if (!(yield* fs.exists(folder))) return [];
    const slugs = (yield* fs.readDirectory(folder)).flatMap((name) => {
      const slug = name.endsWith(CHANNEL_SUFFIX) ? name.slice(0, -CHANNEL_SUFFIX.length) : "";
      return SLUG_PATTERN.test(slug) ? [slug] : [];
    });
    const channels = yield* Effect.forEach(slugs.toSorted(), get, { concurrency: 8 });
    return channels.filter((channel) => channel !== undefined);
  });

  /** The channel's folder, its head and its conversation, where they are not yet. */
  const ensure: Channels["ensure"] = (slug) =>
    heads.withPermits(1)(
      Effect.gen(function* () {
        if (!SLUG_PATTERN.test(slug))
          throw new Error(`unreachable: "${slug}" is no channel's slug`);
        if (yield* fs.exists(headOf(slug))) return;
        yield* fs.makeDirectory(folderOf(slug), { recursive: true });
        yield* conversations.ensure(path.join(folderOf(slug), MESSAGES));
        // The head last: a folder without one is no channel yet.
        yield* fs.writeFileString(
          headOf(slug),
          headText("", { title: slug, description: null, read: null }),
          { flag: "wx" },
        );
      }),
    );

  const post: Channels["post"] = (slug, input) =>
    posting.withPermits(1)(
      Effect.gen(function* () {
        if (!SLUG_PATTERN.test(slug))
          throw new Error(`unreachable: "${slug}" is no channel's slug`);
        const now = yield* DateTime.now;
        const all = yield* list;
        // A key names one post, wherever it went: posted to another channel, it is refused.
        const elsewhere = all.find(
          (channel) =>
            channel.slug !== slug &&
            input.key !== undefined &&
            channel.messages.some((message) => message.key === input.key),
        );
        if (elsewhere !== undefined)
          return yield* Effect.fail({
            message: `The key was posted to the channel "${elsewhere.slug}" already.`,
          });
        yield* ensure(slug);
        // After every channel's newest due, so a reader's cursor, a message's name, is passed by no later one.
        const newest = all
          .flatMap((channel) =>
            channel.messages.flatMap((message) => (isDue(message, now) ? [message.name] : [])),
          )
          .reduce<string | undefined>(
            (max, name) => (max === undefined || name > max ? name : max),
            undefined,
          );
        const message = yield* conversations.append(
          path.join(folderOf(slug), MESSAGES),
          input,
          newest,
        );
        return { channel: yield* read(slug), message };
      }),
    );

  const markRead: Channels["markRead"] = (slug, name) =>
    heads.withPermits(1)(
      Effect.gen(function* () {
        const channel = yield* get(slug);
        if (channel === undefined) return undefined;
        if (!channel.messages.some((message) => message.name === name))
          return yield* Effect.fail({
            message: `${name} is no message of the channel ${slug}.`,
          });
        if (channel.read !== null && channel.read >= name) return channel;
        const text = yield* fs.readFileString(headOf(slug));
        // Written aside, then renamed over the head, so a reader never meets it half written.
        const aside = path.join(folderOf(slug), `.${HEAD_FILE}.writing`);
        yield* fs.writeFileString(aside, headText(text, { ...parseHead(text), read: name }));
        yield* fs.rename(aside, headOf(slug));
        return { ...channel, read: name };
      }),
    );

  return { folder, list, get, ensure, post, markRead } satisfies Channels;
});
