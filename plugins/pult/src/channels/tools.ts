// `pult_channel_post` (design §10): any thread posts a message to a channel, as its Star where it is a
// Star's thread, else as the user, the thread and its environment (this server's) named in the
// message's front matter. Registered on the extension contract (`tools.register`), so an outside MCP
// client is refused and not offered it.
import {
  Effect,
  type ExtensionHost,
  Schema,
  Tool,
  Toolkit,
  type ToolCaller,
} from "../extension.ts";
import { starAuthor } from "../conversation/conversation.ts";
import type { ChannelPeople } from "./rows.ts";
import { type Channels, SLUG_PATTERN } from "./channels.ts";

/** A post to a channel that the rows show at once: `Channels.post`, then the rows published. */
export type PostToChannel = Channels["post"];

/** A refusal, on the wire as upstream's `OrchestratorMcpFailure`: agents read its `code` and `message`. */
export class ChannelRefused extends Schema.TaggedError<ChannelRefused>()("OrchestratorMcpFailure", {
  code: Schema.Literals(["invalid_request", "orchestration_error"]),
  message: Schema.String,
}) {}

const MAX_TEXT_LENGTH = 120000;

const PostTool = Tool.make("pult_channel_post", {
  description:
    "Post a message to a channel in Pult. A channel is a durable conversation outside any thread or Star: a folder of Markdown messages, each written once and never changed, which the user reads and answers in Pult and any thread or watcher may post to. `channel` is its slug; a slug with no channel yet creates it. The message is written as your Star (`<username>+<star>`) where this thread is a Star's, else as the user, and names this thread and its environment either way. Posting wakes and starts nothing: watchers of the channel hear it as `pult.channels.posted`, and the user sees the channel in the Inbox until they look at it. The result's `file` is the message; its folder holds the channel's other messages in name order.",
  parameters: Schema.Struct({
    channel: Schema.String.check(Schema.isPattern(SLUG_PATTERN)).annotate({
      description:
        "The channel's slug: lowercase letters, digits and hyphens, starting with a letter or a digit, up to 51 characters.",
    }),
    text: Schema.String.check(Schema.isMaxLength(MAX_TEXT_LENGTH)).annotate({
      description:
        "The message, in Markdown; name any file the reader should open by its path in the text.",
    }),
  }),
  success: Schema.Struct({ channel: Schema.String, file: Schema.String }),
  failure: ChannelRefused,
  failureMode: "return",
})
  .annotate(Tool.Title, "Post to a channel")
  .annotate(Tool.Destructive, false);

const ChannelsToolkit = Toolkit.make(PostTool);
const isRefused = Schema.is(ChannelRefused);

/** The author a thread posts as: its Star's, else the user's. */
const threadAuthor = Effect.fn("ChannelTools.threadAuthor")(function* (
  people: ChannelPeople,
  thread: string,
) {
  const username = yield* people.username;
  const star = yield* people.starOf(thread);
  if (star === undefined) return username;
  const author = starAuthor(username, star.name);
  if (author === undefined)
    return yield* Effect.fail({
      message: `The Star's name cannot be spelt in a message's author: "${star.name}".`,
    });
  return author;
});

/** Registers the tool, last in the plugin's activation, once everything else is up. */
export const register = Effect.fn("ChannelTools.register")(function* (
  host: ExtensionHost,
  post: PostToChannel,
  people: ChannelPeople,
  /** This server's environment: a calling thread is one of its own. */
  environment: string,
) {
  const handle = Effect.fn("ChannelTools.post")(
    function* (input: typeof PostTool.parametersSchema.Type, caller: ToolCaller) {
      if (input.text.trim() === "")
        return yield* new ChannelRefused({
          code: "invalid_request",
          message: "`text` is empty: write the message.",
        });
      const author = yield* threadAuthor(people, caller.thread.id);
      const { message } = yield* post(input.channel, {
        author,
        text: input.text,
        thread: { id: caller.thread.id, environment },
      });
      return { channel: input.channel, file: message.file };
    },
    Effect.mapError((error) =>
      isRefused(error)
        ? error
        : new ChannelRefused({ code: "orchestration_error", message: error.message }),
    ),
  );
  yield* host.tools.register(ChannelsToolkit, {
    pult_channel_post: { access: "acts-as-caller", handle },
  });
});
