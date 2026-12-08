/**
 * `pult.channels.posted` (design §10): one event per message any writer leaves in a channel, read at
 * once on subscribe and on each change in the channels folder. The cursor is the last message's name:
 * told in name order (then slug), so one whose name sorts before it is never told (`Channels.post`).
 */
import { type Channels, isDue } from "../../channels/channels.ts";
import { type Conversations, parseMessageName } from "../../conversation/conversation.ts";
import { DateTime, Effect, FileSystem, Queue, Schema, Stream } from "../../host.ts";
import { PultGroup } from "../package/pult.ts";
import { CursorLost, passed, source, type Subscribed, type Told } from "../runtime.ts";
import type { Delivered } from "../store.ts";

const isCursorLost = Schema.is(CursorLost);

/** A position before any message: where a subscription starts while its channels hold none. */
const BEFORE_ANY = "none";

/** How long a change waits for the rest of its burst before the folder is read. */
const SETTLE = "100 millis";

/**
 * When the folder is read with no change heard: soon after the first read, since a watch has no
 * signal of being ready, then now and then, for a change a watch missed and a message falling due.
 */
const FIRST_BACKSTOP = "1 second";
const BACKSTOP = "30 seconds";

/** As `>` and a plain sort compare, which is the order a conversation's names keep. */
const byCodeUnits = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

interface Filter {
  readonly channel?: string;
}

/** `pult.channels.posted` over `channels`, each message's text read by `text`. `origin` is the events' `source`. */
export const make = Effect.fn("WatcherSources.channels")(function* (
  origin: string,
  channels: Pick<Channels, "folder" | "list">,
  text: Conversations["text"],
) {
  const fs = yield* FileSystem.FileSystem;

  /** The messages of the filter's channels, in the order they are told. */
  const messages = (filter: Filter) =>
    Effect.map(Effect.zip(channels.list, DateTime.now), ([all, now]) => {
      const told = all
        .filter((channel) => filter.channel === undefined || channel.slug === filter.channel)
        .flatMap((channel) => channel.messages.map((message) => ({ channel, message })))
        .toSorted(
          (a, b) =>
            byCodeUnits(a.message.name, b.message.name) ||
            byCodeUnits(a.channel.slug, b.channel.slug),
        );
      // Up to the first not yet due, which waits for its time with every message after it.
      const due = told.findIndex(({ message }) => !isDue(message, now));
      return due === -1 ? told : told.slice(0, due);
    });

  return source("pult", PultGroup, "channels.posted", ({ filter, cursor }: Subscribed<Filter>) =>
    Stream.callback<Told, CursorLost>((queue) =>
      Effect.gen(function* () {
        if (cursor !== undefined && cursor !== BEFORE_ANY && parseMessageName(cursor) === undefined)
          return yield* new CursorLost({
            message: `Its cursor, "${cursor}", is no message's file name, so the messages after it are unknown; it delivers from now.`,
          });
        // Watched before the first read, so a message landing between the two wakes the loop.
        const changed = yield* Queue.sliding<void>(1);
        yield* fs.makeDirectory(channels.folder, { recursive: true });
        yield* fs.watch(channels.folder, { recursive: true }).pipe(
          Stream.runForEach(() => Queue.offer(changed, undefined)),
          Effect.orDie,
          Effect.catchCause((cause) => Queue.failCause(queue, cause)),
          Effect.forkScoped,
        );

        let backstop: typeof FIRST_BACKSTOP | typeof BACKSTOP = FIRST_BACKSTOP;
        let after: string | null;
        if (cursor === undefined) {
          after = (yield* messages(filter)).at(-1)?.message.name ?? null;
          Queue.offerUnsafe(queue, passed(after ?? BEFORE_ANY));
        } else after = cursor === BEFORE_ANY ? null : cursor;

        for (;;) {
          // Each told as it is read, so a failure part way leaves the cursor past those before it.
          yield* messages(filter).pipe(
            Effect.flatMap((all) =>
              Effect.forEach(
                all.filter(({ message }) => after === null || message.name > after),
                ({ channel, message }) =>
                  Effect.map(text(message.file), (body) => {
                    Queue.offerUnsafe(queue, {
                      id: message.name,
                      source: origin,
                      type: "pult.channels.posted",
                      subject: channel.slug,
                      time: message.at,
                      data: {
                        channel: channel.slug,
                        file: message.file,
                        author: message.author,
                        thread: message.thread,
                        environment: message.environment,
                        text: body,
                      },
                    } satisfies Delivered);
                    after = message.name;
                  }),
                { discard: true },
              ),
            ),
            // Read again at the next change.
            Effect.catch((error) =>
              Effect.logWarning("The watchers' channels source could not read the channels.", {
                channel: filter.channel,
                cause: error,
              }),
            ),
          );
          const heard = yield* Queue.take(changed).pipe(Effect.timeoutOption(backstop));
          backstop = BACKSTOP;
          if (heard._tag === "None") continue;
          yield* Effect.sleep(SETTLE);
          yield* Queue.clear(changed);
        }
      }).pipe(
        // What the loop does not catch ends the subscription loudly: the runtime logs it and subscribes again.
        Effect.catchIf(
          <E>(error: E | CursorLost): error is Exclude<E, CursorLost> => !isCursorLost(error),
          Effect.die,
        ),
        Effect.catchCause((cause) => Queue.failCause(queue, cause)),
        Effect.forkScoped,
      ),
    ),
  );
});
