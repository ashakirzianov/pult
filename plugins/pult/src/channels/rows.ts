// The channels as rows (`host.ui`, `shelf-row`): each on the Channels shelf, and in the Inbox while a
// message is newer than the user's last look, which the page's `seen` moves; a click opens the ask's
// page of turns and reply box over its messages. Built whole at activation, on each change in the
// channels folder, whoever wrote it, and after each of the plugin's own writes.
import {
  ActionRefused,
  Effect,
  type ExtensionHost,
  FileSystem,
  Path,
  Semaphore,
  SendRefused,
  type SlotItem,
  Stream,
} from "../extension.ts";
import { attachmentName, type Reply, replyText, unheldKind } from "../asks/turns.ts";
import { type Message, parseMessageName, starAuthor } from "../conversation/conversation.ts";
import { type Channel, type Channels, unread } from "./channels.ts";

type Row = SlotItem<"shelf-row">;
type Author = NonNullable<Row["open"]["page"]>["turns"][number]["author"];

/** A Star as a message's author names it. */
interface ChannelStar {
  readonly id: string;
  readonly name: string;
}

/** Who writes to channels, as the plugin's other features know them: a port, as the asks' `AskStars` is. */
export interface ChannelPeople {
  /** The username the machine's monore login acts for (`../monore/username.ts`). */
  readonly username: Effect.Effect<string, { readonly message: string }>;
  /** The Star whose thread it is: an old-form Star's conversation, or a thread carrying a Star's tag. */
  readonly starOf: (
    thread: string,
  ) => Effect.Effect<ChannelStar | undefined, { readonly message: string }>;
  /** Every Star of this server, which a message's author names by its name. */
  readonly stars: Effect.Effect<ReadonlyArray<ChannelStar>, { readonly message: string }>;
  /** The file a composer's attachment was uploaded to; undefined for one removed or expired. */
  readonly upload: (
    attachment: Reply["attachments"][number],
  ) => Effect.Effect<string | undefined, { readonly message: string }>;
  /** Whether the page draws the path as a chip that opens it (`../asks/turns.ts`). */
  readonly opensAsChip: (file: string) => boolean;
}

/** Every channel's, on its card and its page's tab. */
const CHANNEL_ICON = "comment-discussion";
const UNREAD_ICON = "circle-filled";
/** The action the page sends as the user looks at a channel's page (`ExtensionPage.seen`). */
const SEEN = "seen";

/** When the rows are built again with no change heard, as the channels source reads (`../watchers/sources/channels.ts`). */
const FIRST_BACKSTOP = "1 second";
const BACKSTOP = "30 seconds";

const asJson = (rows: ReadonlyArray<Row>) => JSON.stringify(rows);

const keyOf = (slug: string) => `channel:${slug}`;
const slugOf = (key: string) => (key.startsWith("channel:") ? key.slice("channel:".length) : "");

/** What the rows are built from: the username, the Stars by author, and the reply box's project. */
interface Readers {
  readonly username: string;
  /** Each Star by its author's spelling, `<username>+<its name in lower case>`. */
  readonly stars: ReadonlyMap<string, ChannelStar>;
  readonly project: string | undefined;
}

/** A message's author on the page: its Star, else the thread that wrote it, else the user, else its name. */
function authorOf(message: Message, readers: Readers): Author {
  const star = readers.stars.get(message.author);
  if (star !== undefined)
    return {
      named: "star-mark",
      star: star.id,
      fallback: { icon: "account", label: star.name },
    };
  if (message.thread !== null) return { thread: message.thread };
  if (message.author === readers.username) return { user: true };
  return { label: message.author, icon: "account" };
}

/** A message's author as the card names it. */
function authorName(message: Message, readers: Readers): string {
  const star = readers.stars.get(message.author);
  if (star !== undefined) return star.name;
  return message.author === readers.username ? "You" : message.author;
}

function rowOf(channel: Channel, readers: Readers): Row {
  const last = channel.messages.at(-1);
  const fresh = unread(channel);
  return {
    key: keyOf(channel.slug),
    shelf: "channels",
    ...(fresh ? { inbox: true as const } : {}),
    title: channel.title,
    icon: CHANNEL_ICON,
    poster: {
      label: last === undefined ? channel.slug : authorName(last, readers),
      icon: CHANNEL_ICON,
    },
    status: {
      icon: fresh ? UNREAD_ICON : CHANNEL_ICON,
      label: fresh ? "Unread" : "Read",
      ...(last === undefined ? {} : { time: { at: last.at, as: "age" as const } }),
    },
    actions: [],
    // A channel with no message opens its page too: its reply box is where the user speaks first.
    open: {
      page: {
        turns: channel.messages.map((message) => ({
          file: message.file,
          author: authorOf(message, readers),
          at: message.at,
        })),
        seen: SEEN,
        ...(readers.project === undefined
          ? {}
          : {
              reply: {
                project: readers.project,
                placeholder: `Write to ${channel.title}`,
                chips: [],
              },
            }),
      },
    },
  };
}

interface ChannelRows {
  /** The rows again, every channel read anew. A failure is logged, the page keeping the last. */
  readonly publish: Effect.Effect<void>;
}

export const make = Effect.fn("ChannelRows.make")(function* (
  host: ExtensionHost,
  channels: Channels,
  people: ChannelPeople,
  /** The channels' part of the plugin's rows (`../shelf/shelf.ts`). */
  ui: ExtensionHost["ui"],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const publishing = yield* Semaphore.make(1);
  /** The reply box's project, the channels folder's, once a channel is there to reply to. */
  let project: string | undefined;

  /** The channels folder's project, registered where it is not yet; hidden as the asks folder's is. */
  const keepProject = Effect.gen(function* () {
    if (project !== undefined) return project;
    const there = (yield* host.projects.list()).find(
      (each) =>
        each.archivedAt === null &&
        path.resolve(each.workspaceRoot) === path.resolve(channels.folder),
    );
    project =
      there?.id ??
      (yield* host.projects.create({ title: "Channels", workspaceRoot: channels.folder })).id;
    return project;
  });

  /** The rows last published, as JSON: a build that reads the same publishes nothing. */
  let published: string | undefined;
  const publishRows = (rows: ReadonlyArray<Row>) =>
    Effect.suspend(() => {
      const json = asJson(rows);
      if (json === published) return Effect.void;
      return ui.publish("shelf-row", rows).pipe(
        Effect.andThen(
          Effect.sync(() => {
            published = json;
          }),
        ),
      );
    });

  const build = Effect.gen(function* () {
    const all = yield* channels.list;
    if (all.length === 0) return yield* publishRows([]);
    const username = yield* people.username;
    const stars = new Map(
      (yield* people.stars).flatMap((star) => {
        const author = starAuthor(username, star.name);
        return author === undefined ? [] : [[author, star] as const];
      }),
    );
    const readers: Readers = {
      username,
      stars,
      project: yield* keepProject,
    };
    yield* publishRows(all.map((channel) => rowOf(channel, readers)));
  });

  const publish: ChannelRows["publish"] = publishing
    .withPermits(1)(build)
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Pult could not publish the channels' rows.", { cause }),
      ),
    );

  yield* ui.onAction(({ key, action, value }) =>
    Effect.gen(function* () {
      if (action !== SEEN || value === undefined)
        return yield* new ActionRefused({ message: `Channels have no action "${action}".` });
      const marked = yield* channels
        .markRead(slugOf(key), path.basename(value))
        .pipe(Effect.mapError((error) => new ActionRefused({ message: error.message })));
      if (marked === undefined)
        return yield* new ActionRefused({ message: "No channel has this key on this server." });
      yield* publish;
    }),
  );

  /**
   * Saves the upload in the channel's conversation, beside its messages, as `name` or with `-2` and on
   * before its extension; a name a message's would be read as one, so it is `attached-<name>`.
   */
  const saveAttachment = Effect.fn("ChannelRows.saveAttachment")(function* (
    channel: Channel,
    upload: string,
    attached: string,
  ) {
    const name = parseMessageName(attached) === undefined ? attached : `attached-${attached}`;
    const extension = path.extname(name);
    const stem = path.basename(name, extension);
    let file = path.join(channel.messagesFolder, name);
    for (let next = 2; yield* fs.exists(file); next++)
      file = path.join(channel.messagesFolder, `${stem}-${next}${extension}`);
    yield* fs.copyFile(upload, file);
    return file;
  });

  yield* ui.onSend(({ key, last, message }) =>
    Effect.gen(function* () {
      const channel = yield* channels.get(slugOf(key));
      if (channel === undefined)
        return yield* Effect.fail({ message: "No channel has this key on this server." });
      // `""`: the page showed no turn, as a channel's before its first message.
      if (last !== "" && !channel.messages.some((each) => each.file === last))
        return yield* Effect.fail({
          message: `The page showed ${last} last, which is no message of this channel.`,
        });
      const unheld = unheldKind(message);
      if (unheld !== undefined)
        return yield* Effect.fail({
          message: `todo: a "${unheld}" in a message, which holds text, citations and attachments`,
        });
      const files = new Map<string, string>();
      for (const attachment of message.attachments) {
        const upload = yield* people.upload(attachment);
        if (upload === undefined)
          return yield* Effect.fail({
            message: `The attachment "${attachment.name}" was removed or has expired.`,
          });
        files.set(
          attachment.id,
          yield* saveAttachment(channel, upload, attachmentName(attachment.name)),
        );
      }
      // A path the page cites relative to the reply box's project, the channels folder.
      const text = replyText(message, files, people.opensAsChip, (file) =>
        path.isAbsolute(file) ? file : path.join(channels.folder, file),
      );
      const posted = yield* channels.post(channel.slug, {
        author: yield* people.username,
        text,
      });
      // The user has read what the page showed, and their own message where nothing came between.
      const before = posted.channel.messages.findIndex((each) => each.name === posted.message.name);
      const crossed = (posted.channel.messages[before - 1]?.file ?? "") !== last;
      if (!crossed) yield* channels.markRead(channel.slug, posted.message.name);
      else if (last !== "") yield* channels.markRead(channel.slug, path.basename(last));
      yield* publish;
    }).pipe(Effect.mapError((error) => new SendRefused({ message: error.message }))),
  );

  // A message any writer leaves in the folder, as the plugin's own, rebuilds the rows; the changes
  // of a burst that come while they are built make one build more.
  yield* fs.makeDirectory(channels.folder, { recursive: true });
  yield* Effect.forkScoped(
    fs.watch(channels.folder, { recursive: true }).pipe(
      Stream.buffer({ capacity: 1, strategy: "sliding" }),
      Stream.runForEach(() => publish),
      Effect.catchCause((cause) =>
        Effect.logWarning("The watch of the channels folder failed.", { cause }),
      ),
    ),
  );
  yield* Effect.forkScoped(publish);
  // Read again with no change heard: a watch has no signal of being ready, and may miss one.
  yield* Effect.forkScoped(
    Effect.sleep(FIRST_BACKSTOP).pipe(
      Effect.andThen(Effect.forever(publish.pipe(Effect.andThen(Effect.sleep(BACKSTOP))))),
    ),
  );
  return { publish } satisfies ChannelRows;
});
