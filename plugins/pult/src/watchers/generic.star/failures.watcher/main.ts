import { type Context, on, pult, watcher } from "@pult/watcher";

import { main } from "../lib/settings.ts";

/** A failure seen, under its key: the first time was written, each repeat only counted. */
export interface Seen {
  readonly count: number;
}

/** A message this watcher wrote to `main`, under `post:<file>`. */
export interface Posted {
  readonly file: string;
}

/** What this watcher keeps in its state. */
export type Kept = Seen | Posted;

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

const WHERE = "`pult_watcher_list` shows the watcher's last failures and the path of its record.";
const REPEAT =
  "A repeat of this failure is counted, not written again, save once more if it comes on a message written here.";
const ON_OURS =
  "It failed on a message written here about a failure, so its further failures on such messages, whatever their error, are counted and not written until another version of it loads.";

/**
 * Writes `text` to `main`, as no thread, the first time `same` is seen, and keeps the message it
 * wrote; a repeat is counted and not written. A failure in this watcher raises nothing: each of its
 * handlers handles a failure event.
 */
const once = async (
  id: string,
  same: ReadonlyArray<string>,
  text: string,
  { pult, state }: Context<Kept>,
) => {
  const key = JSON.stringify(same);
  const seen = await state.get(key);
  const count = seen !== undefined && "count" in seen ? seen.count : 0;
  if (count === 0) {
    const { file } = await pult.channels.post({ key: `failure:${id}`, channel: main, text });
    await state.set(`post:${file}`, { file });
  }
  await state.set(key, { count: count + 1 });
};

export default watcher([
  on(pult.watchers.failed({}), async (event, context: Context<Kept>) => {
    const { watcher, version, kind, event: failed, error, attempt } = event.data;
    // A watcher that fails on every message in `main` fails on each message written here too, with
    // an error that may name it: on those, one failure per watcher and version is written, whatever its error.
    const ours =
      failed.type === "pult.channels.posted" &&
      failed.subject === main &&
      // The data of a `pult.channels.posted` event, as its source declares it.
      (await context.state.get(`post:${(failed.data as { readonly file: string }).file}`)) !==
        undefined;
    const what = kind === "threw" ? "threw" : "ran past its deadline";
    const text = `The watcher \`${watcher}\` ${what} on a \`${failed.type}\` event about \`${failed.subject}\` (version \`${version}\`, attempt ${attempt}):\n\n${block(error)}\n\n${WHERE} ${ours ? ON_OURS : REPEAT}`;
    await once(event.id, ours ? [watcher, version] : [watcher, version, error], text, context);
  }),
  on(pult.watchers.loadFailed({}), async (event, context: Context<Kept>) => {
    const { watcher, version, error, running } = event.data;
    const still =
      running === null ? "no version of it runs" : `its version \`${running}\` keeps running`;
    const text = `The watcher \`${watcher}\`'s version \`${version}\` did not load, and ${still}:\n\n${block(error)}\n\n${WHERE} ${REPEAT}`;
    await once(event.id, [watcher, version, error], text, context);
  }),
  on(pult.watchers.missed({}), async (event, context: Context<Kept>) => {
    const { watcher, subscription, error } = event.data;
    const text = `The watcher \`${watcher}\` lost events of its subscription \`${subscription}\`, which hears them from now on:\n\n${block(error)}\n\n${WHERE} ${REPEAT}`;
    await once(event.id, [watcher, subscription, error], text, context);
  }),
]);
