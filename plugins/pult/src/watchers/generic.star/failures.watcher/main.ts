import { type Context, on, pult, watcher } from "@pult/watcher";

import { main } from "../lib/settings.ts";

/** A failure seen, under its key: the first time was written, each repeat only counted. */
export interface Seen {
  readonly count: number;
}

/** How much of an error a message holds: a channel takes a message of up to 120,000 characters. */
const LONGEST = 100_000;

/** `error` in a fenced block whose fence no run of backticks in it closes, cut where it is too long for a message. */
const block = (error: string) => {
  const text =
    error.length > LONGEST
      ? `${error.slice(0, LONGEST)}\n… and ${error.length - LONGEST} characters more, in the watcher's record.`
      : error;
  const longest = Math.max(0, ...Array.from(text.matchAll(/`+/gu), ([run]) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
};

const WHERE =
  "`pult_watcher_list` shows the watcher's last failures and the path of its record. A repeat of this failure is counted, not written again.";

/**
 * Writes `text` to `main`, as no thread, the first time `same` is seen: a failure's watcher, its
 * version (for a lost subscription, the subscription) and its error. A repeat is counted and not
 * written, so a watcher that fails on every message in `main` does not fail for ever on the messages
 * written here. A failure in this watcher raises nothing: each of its handlers handles a failure event.
 */
const once = async (
  id: string,
  same: ReadonlyArray<string>,
  text: string,
  { pult, state }: Context<Seen>,
) => {
  const key = JSON.stringify(same);
  const seen = await state.get(key);
  if (seen === undefined) await pult.channels.post({ key: `failure:${id}`, channel: main, text });
  await state.set(key, { count: (seen?.count ?? 0) + 1 });
};

export default watcher([
  on(pult.watchers.failed({}), async (event, context: Context<Seen>) => {
    const { watcher, version, kind, event: failed, error, attempt } = event.data;
    const what = kind === "threw" ? "threw" : "ran past its deadline";
    const text = `The watcher \`${watcher}\` ${what} on a \`${failed.type}\` event about \`${failed.subject}\` (version \`${version}\`, attempt ${attempt}):\n\n${block(error)}\n\n${WHERE}`;
    await once(event.id, [watcher, version, error], text, context);
  }),
  on(pult.watchers.loadFailed({}), async (event, context: Context<Seen>) => {
    const { watcher, version, error, running } = event.data;
    const still =
      running === null ? "no version of it runs" : `its version \`${running}\` keeps running`;
    const text = `The watcher \`${watcher}\`'s version \`${version}\` did not load, and ${still}:\n\n${block(error)}\n\n${WHERE}`;
    await once(event.id, [watcher, version, error], text, context);
  }),
  on(pult.watchers.missed({}), async (event, context: Context<Seen>) => {
    const { watcher, subscription, error } = event.data;
    const text = `The watcher \`${watcher}\` lost events of its subscription \`${subscription}\`, which hears them from now on:\n\n${block(error)}\n\n${WHERE}`;
    await once(event.id, [watcher, subscription, error], text, context);
  }),
]);
