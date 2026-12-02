// Pult's, not upstream's (monore `pult/decisions`, `extension-ui-vocabulary`): what extensions publish
// into the page's UI slots, on A2UI's model, and the payloads of the three RPCs that carry them. An
// addition (a slot, an optional field, an `Input` member) needs no bump of the extension contract;
// changing or removing one does.
import * as Schema from "effect/Schema";

import { ChatAttachment } from "./chatAttachment.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

const NonEmpty = Schema.String.check(Schema.isNonEmpty());

/** A codicon id; the page draws nothing for one it does not know, and logs it once. */
export const ExtensionIcon = NonEmpty;

export const ExtensionTime = Schema.Struct({
  at: Schema.String,
  /** `age`: how long ago, or until; `clock`: the time of day, with the date when not today. */
  as: Schema.Literals(["age", "clock"]),
});
export type ExtensionTime = typeof ExtensionTime.Type;

/** A time in a row drawn ahead: a published one, or one the page fills, the click's own instant or the action's input's value. */
export const ExtensionTimeAhead = Schema.Union([
  ExtensionTime,
  Schema.Struct({ of: Schema.Literals(["click", "input"]), as: Schema.Literals(["age", "clock"]) }),
]);
export type ExtensionTimeAhead = typeof ExtensionTimeAhead.Type;

export const ExtensionShelf = Schema.Literals(["inbox", "working", "snoozed", "settled"]);

/** One of Pult's built-in components by name, data only; a page lacking it draws `fallback`. */
export const ExtensionNamed = Schema.Struct({
  named: Schema.Literal("star-mark"),
  star: NonEmpty,
  channel: Schema.optional(NonEmpty),
  fallback: Schema.Struct({ icon: ExtensionIcon, label: NonEmpty }),
});
export type ExtensionNamed = typeof ExtensionNamed.Type;

/**
 * What an action asks for before it is sent, a union declared inputs grow by members. `instant`:
 * Pult's time menu, its presets then Custom… titled by `label`, every choice in the future, sent as
 * `value` in ISO 8601; a dismissal sends nothing.
 */
export const ExtensionInput = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("instant"), label: NonEmpty }),
]);
export type ExtensionInput = typeof ExtensionInput.Type;

/**
 * What an action, or a send of a handled reply or a reply box, does to its row, as its extension
 * knows it before it runs: the page draws the row so at the click, until the extension publishes
 * the row changed (its shelf, status, actions or page's turns) or refuses. The rest of the row
 * stays as published. A handler that finds another outcome publishes that one instead.
 */
export const ExtensionThen = Schema.Struct({
  shelf: ExtensionShelf,
  status: Schema.Struct({
    icon: ExtensionIcon,
    label: Schema.String,
    time: Schema.optional(ExtensionTimeAhead),
  }),
});
export type ExtensionThen = typeof ExtensionThen.Type;

export const ExtensionAction = Schema.Struct({
  id: NonEmpty,
  label: NonEmpty,
  icon: ExtensionIcon,
  /** Draws the label beside the icon. */
  text: Schema.optional(Schema.Literal(true)),
  input: Schema.optional(ExtensionInput),
  /** Declared only where the extension knows the outcome; with none, the row is pending until the answer. */
  then: Schema.optional(ExtensionThen),
});
export type ExtensionAction = typeof ExtensionAction.Type;

/**
 * Where a composer writes, on the extension's environment: a thread's own composer, or one bound
 * to no thread whose every send goes to the extension's send handler (`extensions.send`).
 * `project` gives the composer its models and limits; `model` is what its picker shows until the
 * user picks, null for the composer's own.
 */
export const ExtensionTarget = Schema.Union([
  Schema.Struct({ thread: NonEmpty }),
  Schema.Struct({
    handled: Schema.Struct({
      project: NonEmpty,
      placeholder: Schema.optional(Schema.String),
      note: Schema.optional(Schema.String),
      model: Schema.optional(Schema.NullOr(ModelSelection)),
    }),
  }),
]);
export type ExtensionTarget = typeof ExtensionTarget.Type;

/** A suggested reply: a click fills the input and sends nothing. */
export const ExtensionChip = Schema.Struct({ label: NonEmpty, text: NonEmpty });
export type ExtensionChip = typeof ExtensionChip.Type;

export const ExtensionReply = Schema.Struct({
  target: ExtensionTarget,
  /** After the name in "Reply to **name** · note"; display only. */
  note: Schema.optional(Schema.String),
  chips: Schema.Array(ExtensionChip).check(Schema.isMaxLength(4)),
  /** What a send through a handled target does to the row. */
  then: Schema.optional(ExtensionThen),
});
export type ExtensionReply = typeof ExtensionReply.Type;

/** A thread (its project's icon, its title), or a named component. */
export const ExtensionPoster = Schema.Union([Schema.Struct({ thread: NonEmpty }), ExtensionNamed]);
export type ExtensionPoster = typeof ExtensionPoster.Type;

/** One turn of a row's page. */
export const ExtensionTurn = Schema.Struct({
  /**
   * A Markdown file's absolute path on the extension's environment, named once on its page. It is
   * written once, before it is published, and never changed: the page reads it once.
   */
  file: NonEmpty,
  /** The user ("You"), or a poster, whose name opens its thread or its Star's channel. */
  author: Schema.Union([Schema.Struct({ user: Schema.Literal(true) }), ExtensionPoster]),
  /** When it was written, ISO 8601. */
  at: Schema.String,
});
export type ExtensionTurn = typeof ExtensionTurn.Type;

/**
 * The reply box under a page's turns: text, citations, attachments and a draft kept per row, with
 * no model, mode or worktree control, and no menus: a typed `@`, `/`, `$` or `#` is text. Its send goes to the extension's send handler with `last`
 * (`ExtensionSendInput`) and no model, and the page stays whatever the answer.
 */
export const ExtensionReplyBox = Schema.Struct({
  /** A project on the extension's environment that the box's draft is kept in; the page shows nothing of it. */
  project: NonEmpty,
  placeholder: Schema.optional(Schema.String),
  chips: Schema.Array(ExtensionChip).check(Schema.isMaxLength(4)),
  /** What a send does to the row, from any shelf, Settled among them. */
  then: Schema.optional(ExtensionThen),
});
export type ExtensionReplyBox = typeof ExtensionReplyBox.Type;

/** A page of turns, in order, titled by its row; while the row is on Settled, its status after the last one. */
export const ExtensionPage = Schema.Struct({
  turns: Schema.Array(ExtensionTurn).check(Schema.isMinLength(1)),
  reply: Schema.optional(ExtensionReplyBox),
});
export type ExtensionPage = typeof ExtensionPage.Type;

/** A row on one of the thread shelves, drawn as a thread's card is. */
export const ExtensionShelfRow = Schema.Struct({
  key: NonEmpty,
  shelf: ExtensionShelf,
  title: Schema.String,
  /**
   * The row's own icon, on its card in place of its poster's and on its page's tab. A status with
   * the same icon is drawn on the card without it.
   */
  icon: Schema.optional(ExtensionIcon),
  poster: ExtensionPoster,
  status: Schema.Struct({
    icon: ExtensionIcon,
    label: Schema.String,
    time: Schema.optional(ExtensionTime),
  }),
  actions: Schema.Array(ExtensionAction),
  /**
   * A click selects the poster, then opens `page` among its tabs, or opens `file` there and shows
   * `reply`'s composer. A publish refuses `page` beside either of the others.
   */
  open: Schema.Struct({
    page: Schema.optional(ExtensionPage),
    file: Schema.optional(NonEmpty),
    reply: Schema.optional(ExtensionReply),
  }),
});
export type ExtensionShelfRow = typeof ExtensionShelfRow.Type;

/** Each slot an extension may publish into, by its name, with the schema of its items. */
export const EXTENSION_SLOTS = { "shelf-row": ExtensionShelfRow } as const;
export type ExtensionSlot = keyof typeof EXTENSION_SLOTS;
export type ExtensionSlotItem<Slot extends ExtensionSlot> = (typeof EXTENSION_SLOTS)[Slot]["Type"];

/** What a handled composer's Send, or a reply box's, hands the extension; the last three null unless picked there, always from a reply box. */
export const ExtensionComposed = Schema.Struct({
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  /** As any send uploads them, pending until the thread they land in claims them. */
  attachments: Schema.Array(ChatAttachment),
  model: Schema.NullOr(ModelSelection),
  runtimeMode: Schema.NullOr(RuntimeMode),
  interactionMode: Schema.NullOr(ProviderInteractionMode),
});
export type ExtensionComposed = typeof ExtensionComposed.Type;

/** One extension's whole list for one slot, as `extensions.subscribeUi` streams it; items undecoded. */
export const ExtensionUiPublished = Schema.Struct({
  extension: Schema.String,
  slot: Schema.String,
  items: Schema.Array(Schema.Unknown),
});
export type ExtensionUiPublished = typeof ExtensionUiPublished.Type;

export const ExtensionActInput = Schema.Struct({
  extension: Schema.String,
  slot: Schema.String,
  key: Schema.String,
  action: Schema.String,
  /** The action's input, ISO 8601 for an instant; absent for an action with none. */
  value: Schema.optional(Schema.String),
});
export type ExtensionActInput = typeof ExtensionActInput.Type;

export const ExtensionSendInput = Schema.Struct({
  extension: Schema.String,
  slot: Schema.String,
  key: Schema.String,
  /** From a reply box, and only from one: the `file` of the last turn its page showed at the Send with none before it unread. */
  last: Schema.optional(Schema.String),
  message: ExtensionComposed,
});
export type ExtensionSendInput = typeof ExtensionSendInput.Type;

/** The thread a handled send landed in, on the same environment; none from a reply box, whose page stays. */
export const ExtensionSendResult = Schema.Struct({ thread: Schema.optional(Schema.String) });
export type ExtensionSendResult = typeof ExtensionSendResult.Type;

/** Why an action or a send was refused: an unknown name, or the extension's own words. */
export class ExtensionUiRefused extends Schema.TaggedError<ExtensionUiRefused>()(
  "ExtensionUiRefused",
  { message: Schema.String },
) {}
