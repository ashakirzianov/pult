// The plugin's one list of shelf rows (`host.ui`, `shelf-row`), shared by its features, since a publish
// replaces an extension's whole list and it has one action and one send handler. Each feature gets a
// part shaped as `host.ui`: its publish replaces its own rows, the parts' in the order they were made,
// and a row's action or send goes to the part whose rows hold its key.
import {
  ActionRefused,
  Effect,
  type ExtensionHost,
  Semaphore,
  SendRefused,
  type SlotItem,
  type UiAction,
  type UiSend,
} from "../extension.ts";

type Ui = ExtensionHost["ui"];
type Row = SlotItem<"shelf-row">;

interface Part {
  rows: ReadonlyArray<Row>;
  action: ((action: UiAction) => Effect.Effect<void, ActionRefused>) | undefined;
  send: ((send: UiSend) => Effect.Effect<void, SendRefused>) | undefined;
}

export interface Shelf {
  /** A feature's part of the list, `host.ui` to it. */
  readonly part: () => Ui;
}

export const make = Effect.fn("Shelf.make")(function* (ui: Ui) {
  const parts: Array<Part> = [];
  const publishing = yield* Semaphore.make(1);
  const owner = (key: string) => parts.find((part) => part.rows.some((row) => row.key === key));

  yield* ui.onAction((action) => {
    const handle = owner(action.key)?.action;
    return handle === undefined
      ? Effect.fail(new ActionRefused({ message: `No row "${action.key}" takes actions.` }))
      : handle(action);
  });
  yield* ui.onSend((send) => {
    const handle = owner(send.key)?.send;
    return handle === undefined
      ? Effect.fail(new SendRefused({ message: `No row "${send.key}" takes a reply.` }))
      : handle(send);
  });

  const part = (): Ui => {
    const mine: Part = { rows: [], action: undefined, send: undefined };
    parts.push(mine);
    return {
      publish: (slot, items) =>
        publishing.withPermits(1)(
          Effect.suspend(() => {
            if (slot !== "shelf-row") throw new Error(`unreachable: the slot ${slot}`);
            const rows = items as ReadonlyArray<Row>;
            // Its rows are its own once the list holding them is published.
            return ui
              .publish(
                "shelf-row",
                parts.flatMap((part) => (part === mine ? rows : part.rows)),
              )
              .pipe(Effect.tap(() => Effect.sync(() => void (mine.rows = rows))));
          }),
        ),
      onAction: (handle) => Effect.sync(() => void (mine.action = handle)),
      onSend: (handle) => Effect.sync(() => void (mine.send = handle)),
    };
  };

  return { part } satisfies Shelf;
});
