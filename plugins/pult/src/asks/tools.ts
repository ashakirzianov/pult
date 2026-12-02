// `pult_ask`, `pult_ask_settle` and `pult_ask_list` (`asks.ts`): the poster is read from the call, a
// Star's conversation posting as the Star and its channel, any other thread as itself. Registered on
// the extension contract (`tools.register`), so an outside MCP client is refused and not offered them;
// work a fenced link started may post, settle and list its own asks only.
import {
  Effect,
  type ExtensionHost,
  Schema,
  type ToolCaller,
  Tool,
  Toolkit,
} from "../extension.ts";
import { CHANNEL_PATTERN } from "../stars/channels.ts";
import { Ask, AskRefused, type Asks, type AskStars, type Poster } from "./asks.ts";
import type { AskRows } from "./rows.ts";
import { AskThreadId } from "./state.ts";

const AskTool = Tool.make("pult_ask", {
  description:
    "Ask the user for one thing you need from them in Pult: the ask waits in the user's Inbox until they answer or settle it. An ask is a folder of turns, each a Markdown message written once and never changed. `text` is your turn: without an `id` it opens a new ask, whose `title` defaults to the text's first line; name any file the user should read by its path in the text. The user answers with a turn of their own: it comes as a message to this conversation (for a Star, to the channel that asked last) opening `[In reply to your ask <id> \"<title>\", its turns in <folder>…]` and holding that turn alone, its citations quoted and its attachments linked by path. The user does not follow your conversation from the ask, so answer on the ask: `pult_ask` with its `id` and your answer as `text` adds your turn and returns the ask to the user's Inbox, and reopens a settled one. To change what you ask, say so in a new turn; a `title` passed with it replaces the ask's title. The result's `folder` holds every turn, `bundle.md` the first and `comments/<UTC time>-<author>.md` the rest in name order, with the user's attachments beside `bundle.md`: read them when you need the rounds before. If the user settles the ask, a message opening `[From Pult, about your ask <id> \"<title>\"…]` tells you so; a settle that crossed your new turn is refused, though its message may still reach you, and the ask stays open. A message opening the same way also tells you, once per turn of the user's, when the run that received it ended with the ask neither answered nor settled. A thread's ask, unlike a Star's, also reads as settled while its thread is settled, answered or not; a delegated task's thread, unless held open (pinned or kept active, for example), settles by itself soon after its run ends and its parent, if on this server, has the result. Settle an ask with `pult_ask_settle` once it is answered or no longer needed; a settled ask is kept.",
  parameters: Schema.Struct({
    text: Schema.String.check(Schema.isMaxLength(120000)).annotate({
      description:
        "Your turn, in Markdown: what you ask or, with an `id`, your answer or what changed.",
    }),
    title: Schema.optional(
      Schema.String.annotate({
        description:
          "One line; a new ask takes its text's first line by default. With an `id`, replaces the ask's title.",
      }),
    ),
    id: Schema.optional(
      Schema.String.annotate({ description: "One of your own asks, to add a turn to it." }),
    ),
    replies: Schema.optional(
      Schema.Array(Schema.String).annotate({
        description:
          "1 to 4 reply options, each a distinct single line of at most 200 characters, offered above the reply input. A click fills the input, the user may edit it before sending, and the reply arrives as any reply does: nothing tells you which option was clicked. Each turn of yours replaces them; left out, the ask has none.",
      }),
    ),
  }),
  success: Schema.Struct({
    id: Schema.String,
    status: Schema.Literals(["posted"]),
    folder: Schema.String,
  }),
  failure: AskRefused,
  failureMode: "return",
})
  .annotate(Tool.Title, "Ask the user")
  .annotate(Tool.Destructive, false);

const SettleTool = Tool.make("pult_ask_settle", {
  description:
    "Settle one of your own asks in Pult (for a Star, an ask of any of its channels) once it is answered or no longer needed: it leaves the user's Inbox for Settled, and nobody is told. `text` is a closing turn, saying how it ended; it is the one turn of yours that does not return the ask to the Inbox. A settled ask is kept, and `pult_ask` with its `id` reopens it.",
  parameters: Schema.Struct({
    id: Schema.String,
    text: Schema.optional(
      Schema.String.annotate({
        description: "A closing turn, shown last on the settled ask's page.",
      }),
    ),
  }),
  success: Schema.Struct({ id: Schema.String, status: Schema.Literals(["settled"]) }),
  failure: AskRefused,
  failureMode: "return",
})
  .annotate(Tool.Title, "Settle an ask")
  .annotate(Tool.Destructive, false);

const ListTool = Tool.make("pult_ask_list", {
  description:
    "The asks posted in Pult on this server, by default your own: for a Star, every channel's. Name a Star by `star` (its id, with `channel` for one of its channels) or a thread by `thread` to list theirs. Each row has its `status`: `posted` (in the user's Inbox, waiting on the user), `replied` (the user's turn is the last, waiting on the poster), `snoozed` (until `snoozedUntil`), or `settled` (`settled` is when, its thread's settle for a thread's ask while that thread is settled); settled asks are listed only with `settled: true`. Each row's `folder` holds the ask's turns, `bundle.md` the first and `comments/` the rest in name order: read them for the exchange so far. Work started from a linked environment lists only its own.",
  parameters: Schema.Struct({
    star: Schema.optional(Schema.String.annotate({ description: "A Star's id." })),
    channel: Schema.optional(
      Schema.String.check(Schema.isPattern(CHANNEL_PATTERN)).annotate({
        description: "One of the Star's channels, a slug.",
      }),
    ),
    thread: Schema.optional(AskThreadId.annotate({ description: "A thread's id." })),
    settled: Schema.optional(
      Schema.Boolean.annotate({ description: "Whether to list settled asks too." }),
    ),
  }),
  success: Schema.Struct({ asks: Schema.Array(Ask) }),
  failure: AskRefused,
  failureMode: "return",
})
  .annotate(Tool.Title, "List asks")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const AsksToolkit = Toolkit.make(AskTool, SettleTool, ListTool);

const refused = (message: string) => new AskRefused({ code: "invalid_request", message });

/** Registers the tools, last in the plugin's activation, once everything else is up. */
export const register = Effect.fn("PultTools.registerAsks")(function* (
  host: ExtensionHost,
  stars: AskStars,
  asks: Asks,
  rows: AskRows,
) {
  const unavailable = (error: { readonly message: string }) =>
    new AskRefused({ code: "orchestration_error", message: error.message });

  /** Who calls: its poster, a Star's conversation as the Star and its channel. */
  const posterOf = (caller: ToolCaller) =>
    stars.posterOf(caller.thread.id).pipe(
      Effect.mapError(unavailable),
      Effect.map((own): Poster => own ?? { thread: caller.thread.id }),
    );

  /** Whether a record's poster is the caller: for a Star, any of its channels. */
  const isOwn = (caller: Poster) => (poster: Poster) =>
    "star" in caller
      ? "star" in poster && poster.star === caller.star
      : "thread" in poster && poster.thread === caller.thread;

  const list = Effect.fn("PultTools.listAsks")(function* (
    input: typeof ListTool.parametersSchema.Type,
    caller: ToolCaller,
  ) {
    const poster = yield* posterOf(caller);
    if (input.star !== undefined && input.thread !== undefined)
      return yield* refused("Name a `star` or a `thread`, not both.");
    if (input.channel !== undefined && input.thread !== undefined)
      return yield* refused("A `channel` is a Star's: name it with `star`, not `thread`.");
    const named = input.star !== undefined || input.thread !== undefined;
    const star = input.star ?? (named || !("star" in poster) ? undefined : poster.star);
    if (input.channel !== undefined && star === undefined)
      return yield* refused("A `channel` is a Star's: name the Star with `star`.");
    const thread = input.thread ?? (named || !("thread" in poster) ? undefined : poster.thread);
    const own = "star" in poster ? star === poster.star : thread === poster.thread;
    if (caller.fenced && !own)
      return yield* new AskRefused({
        code: "capability_denied",
        message:
          "This work was started through a linked environment, so it may list only its own asks. A link paired with full access is not limited this way.",
      });
    const found = yield* asks
      .list({ star, channel: input.channel, thread, settled: input.settled === true })
      .pipe(Effect.mapError(unavailable));
    // What the rows read of an ask is no tool's.
    return {
      asks: found.map(
        ({ waitingOn: _waitingOn, turns: _turns, threadSettled: _settled, ...ask }) => ask,
      ),
    };
  });

  yield* host.tools.register(AsksToolkit, {
    pult_ask: {
      access: "acts-as-caller",
      // Its caller's run may be its conversation's first since a wake.
      handle: (input, caller) =>
        Effect.flatMap(posterOf(caller), (poster) => asks.post(poster, input)).pipe(
          Effect.tap((posted) => rows.publish(posted.id)),
        ),
    },
    pult_ask_settle: {
      access: "acts-as-caller",
      handle: (input, caller) =>
        Effect.flatMap(posterOf(caller), (poster) =>
          asks.settleOwn(input.id, isOwn(poster), input.text),
        ).pipe(Effect.tap((settled) => rows.publish(settled.id))),
    },
    pult_ask_list: { access: "reads-as-caller", handle: list },
  });
});
