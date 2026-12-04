/**
 * The thread sources, `pult.threads.*` (design §3): this server's thread events after a cursor, the
 * contract's `threadEventsAfter`, from its head where there is none. The contract's subscription is
 * unbounded and filtered as it is pulled, so each subscription drains it into a queue of its own
 * events while its handlers run. A cursor older than the events the server keeps is `CursorLost`.
 */
import type { ExtensionHost, ThreadEventAfter } from "../../extension.ts";
import { DateTime, Effect, Stream } from "../../host.ts";
import { PultGroup } from "../package/pult.ts";
import { CursorLost, passed, type Source, source, type Subscribed, type Told } from "../runtime.ts";
import type { Delivered } from "../store.ts";

type Tag = ThreadEventAfter["_tag"];

/** Each source's tag in Pult's group, by the contract's tag of its events. */
const SOURCES = {
  settled: "threads.settled",
  unsettled: "threads.unsettled",
  archived: "threads.archived",
  deleted: "threads.deleted",
  "run-ended": "threads.runEnded",
  waiting: "threads.waiting",
} as const satisfies Record<Tag, string>;

interface Filter {
  readonly outcome?: string;
  readonly kind?: string;
}

const matches = (event: ThreadEventAfter, filter: Filter) =>
  event._tag === "run-ended"
    ? filter.outcome === undefined || event.outcome === filter.outcome
    : event._tag === "waiting"
      ? filter.kind === undefined || event.kind === filter.kind
      : true;

const dataOf = (event: ThreadEventAfter) => {
  switch (event._tag) {
    case "run-ended":
      return {
        threadId: event.threadId,
        runId: event.runId,
        messageId: event.messageId,
        outcome: event.outcome,
      };
    case "waiting":
      return { threadId: event.threadId, requestId: event.requestId, kind: event.kind };
    default:
      return { threadId: event.threadId };
  }
};

/** `pult.threads.*` over the contract's thread events. `origin` is the events' `source`: each server numbers its own. */
export const make = (
  origin: string,
  threads: Pick<ExtensionHost, "threadEventsHead" | "threadEventsAfter">,
): ReadonlyArray<Source> =>
  (Object.entries(SOURCES) as ReadonlyArray<[Tag, (typeof SOURCES)[Tag]]>).map(([tag, rpc]) => {
    const told = (event: ThreadEventAfter, now: DateTime.Utc): Delivered => ({
      id: event.id,
      source: origin,
      type: `pult.${rpc}`,
      subject: event.threadId,
      // The contract's events carry no time: it is when the source read the event.
      time: DateTime.formatIso(now),
      data: dataOf(event),
    });
    return source("pult", PultGroup, rpc, ({ filter, cursor }: Subscribed<Filter>) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const start = cursor ?? (yield* threads.threadEventsHead());
          // Each batch read: its events the filter keeps, then the batch's last as a position passed
          // where the filter dropped it, so a narrow subscription's cursor keeps up with the server's.
          const after = threads.threadEventsAfter(start).pipe(
            Stream.mapArrayEffect((read) =>
              Effect.map(DateTime.now, (now) => {
                const out: Array<Told> = read
                  .filter((event) => event._tag === tag && matches(event, filter))
                  .map((event) => told(event, now));
                const last = read[read.length - 1]!;
                if (out.at(-1)?.id !== last.id) out.push(passed(last.id));
                return [out] as const;
              }),
            ),
            Stream.flattenIterable,
          );
          return cursor === undefined ? Stream.concat(Stream.make(passed(start)), after) : after;
        }),
      ).pipe(
        Stream.buffer({ capacity: "unbounded" }),
        Stream.catchTags({
          ThreadEventsPruned: (pruned) =>
            Stream.fail(
              new CursorLost({
                message: `Its cursor, thread event ${pruned.cursor}, is older than the thread events this server keeps (about a day; pruned through ${pruned.prunedThrough}), so the events after it are lost; it delivers from now.`,
              }),
            ),
          // Any other refusal, a cursor past the head included, fails the subscription, which subscribes again.
          HostCallError: (error) => Stream.die(error),
        }),
      ),
    );
  });
