// An ask's `state.yaml`: what of an ask is not a turn, flat, a key per line, read and written as a
// Star's record is (`../stars/record.ts`). The one file of an ask's folder Pult rewrites, so a cited
// line of a turn never moves.
import { Schema } from "../extension.ts";
import { CHANNEL_PATTERN } from "../stars/channels.ts";
import { fieldsOf, quoted } from "../stars/record.ts";

/** A thread's id as `pult_ask_list` advertises it, `ThreadId`'s JSON schema and trim, kept here since an extension bundles no `@t3tools/contracts`. */
export const AskThreadId = Schema.Trim.check(Schema.isNonEmpty());

/** Who posted an ask: a Star's conversation, as the Star and its channel, or any other thread. */
export const Poster = Schema.Union([
  Schema.Struct({
    star: Schema.String,
    channel: Schema.String.check(Schema.isPattern(CHANNEL_PATTERN)),
  }),
  Schema.Struct({ thread: AskThreadId }),
]);
export type Poster = typeof Poster.Type;

const AskState = Schema.Struct({
  title: Schema.String,
  /** A Star's channel is the one that asked last, where the user's turn goes. */
  poster: Poster,
  waitingOn: Schema.Literals(["user", "poster"]),
  /** The time of the first turn, whose file's name holds none. */
  opened: Schema.String,
  /** The time of the poster's latest turn, a closing one included. */
  posted: Schema.String,
  snoozedUntil: Schema.NullOr(Schema.String),
  settled: Schema.NullOr(Schema.String),
  /** The reply options of the poster's latest turn. */
  replies: Schema.fromJsonString(Schema.Array(Schema.String)),
  /** The key of the user's latest turn since the poster's, which its message's id carries: the poster is told if the run it started left the ask unanswered. */
  replyKey: Schema.NullOr(Schema.String),
});
export type AskState = typeof AskState.Type;

const decode = Schema.decodeUnknownEffect(AskState);

export const parseState = (text: string) => {
  const fields = fieldsOf(text.split(/\r?\n/));
  const star = fields.get("star");
  return decode({
    title: fields.get("title"),
    poster:
      star === undefined
        ? { thread: fields.get("thread") }
        : { star, channel: fields.get("channel") },
    waitingOn: fields.get("waiting-on"),
    opened: fields.get("opened"),
    posted: fields.get("posted"),
    snoozedUntil: fields.get("snoozed-until") ?? null,
    settled: fields.get("settled") ?? null,
    replies: fields.get("replies") ?? "[]",
    replyKey: fields.get("reply-key") ?? null,
  });
};

/** The file's text: a key with nothing to say has no line. */
export function stateText(state: AskState): string {
  const { poster } = state;
  const lines: ReadonlyArray<readonly [string, string | null]> = [
    ["title", quoted(state.title)],
    ...("star" in poster
      ? ([
          ["star", quoted(poster.star)],
          ["channel", quoted(poster.channel)],
        ] as const)
      : ([["thread", quoted(poster.thread)]] as const)),
    ["waiting-on", state.waitingOn],
    ["opened", quoted(state.opened)],
    ["posted", quoted(state.posted)],
    ["snoozed-until", state.snoozedUntil === null ? null : quoted(state.snoozedUntil)],
    ["settled", state.settled === null ? null : quoted(state.settled)],
    // A JSON array of strings, which is YAML's flow sequence.
    ["replies", state.replies.length === 0 ? null : JSON.stringify(state.replies)],
    ["reply-key", state.replyKey === null ? null : quoted(state.replyKey)],
  ];
  return lines.flatMap(([key, value]) => (value === null ? [] : [`${key}: ${value}\n`])).join("");
}
