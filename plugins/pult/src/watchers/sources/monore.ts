/**
 * `monore.changed` (design §3): one event per changeset landed on `main` under a prefix, oldest first,
 * read by `monore log` and `diff` outside any checkout, at the automatic-fetch interval and at once
 * after any Get latest. The cursor is the last handled changeset's hash.
 */
import {
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Queue,
  Stream,
  VcsAutomaticFetchInterval,
} from "../../host.ts";
import * as MonoreCli from "../../monore/cli.ts";
import type * as MonoreDriver from "../../monore/driver.ts";
import { MonoreGroup } from "../package/monore.ts";
import { CursorLost, passed, source, type Subscribed, type Told } from "../runtime.ts";
import type { Delivered } from "../store.ts";

/** A position before a prefix's first changeset: where a subscription starts on one with no history yet. */
const BEFORE_ANY = "none";

/** How many changesets one `log` reads while it looks for the cursor. */
const PAGE = 50;

interface Filter {
  readonly under: string;
}

/** The prefix as monore's paths are written, from the tree's root with no trailing `/`. */
const folderOf = (under: string) => under.replace(/\/+$/, "") || "/";

/** The paths a diff of a changeset against its parent changed, from its `diff --git a/<p> b/<p>` lines. */
export const changedPaths = (diff: string): ReadonlyArray<string> => {
  const paths: Array<string> = [];
  const head = "diff --git a/";
  for (const line of diff.split("\n")) {
    if (!line.startsWith(head)) continue;
    // monore follows no renames, so both sides name one path.
    const length = (line.length - head.length - " b/".length) / 2;
    paths.push(`/${line.slice(head.length, head.length + length)}`);
  }
  return paths;
};

/**
 * `monore.changed` through `driver`'s CLI, run in a folder of its own outside any checkout. `origin`
 * is the events' `source`; `page` how many changesets one `log` reads, fewer in a test.
 */
export const make = Effect.fn("WatcherSources.monore")(function* (
  origin: string,
  driver: Pick<MonoreDriver.MonoreVcsDriver, "cli" | "onPull">,
  page: number = PAGE,
) {
  const fs = yield* FileSystem.FileSystem;
  const interval = yield* VcsAutomaticFetchInterval.VcsAutomaticFetchInterval;
  // A path is the tree's, from its root, only outside a checkout.
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "pult-watchers-monore-" });

  const log = (prefix: string, args: ReadonlyArray<string>) =>
    driver.cli
      .json(
        {
          operation: "WatcherSources.monore.log",
          cwd,
          args: ["log", "--json", ...args, folderOf(prefix)],
        },
        MonoreCli.MonoreLog,
      )
      .pipe(
        Effect.map((read) => read.changesets),
        // A prefix nothing was ever written under has no history yet.
        Effect.catchIf(
          (error) =>
            error._tag === "MonoreRefusal" &&
            (error as MonoreCli.MonoreRefusal).code === "no-such-path",
          () => Effect.succeed([] as ReadonlyArray<MonoreCli.MonoreChangeset>),
        ),
      );

  /** The changesets under the prefix after `after`, oldest first; all of them where `after` is null. */
  const since = Effect.fn("WatcherSources.monore.since")(function* (
    prefix: string,
    after: string | null,
  ) {
    const newer: Array<MonoreCli.MonoreChangeset> = [];
    let from: string | undefined;
    for (let skip = 0; ; skip += page) {
      const read = yield* log(prefix, [
        "-n",
        String(page),
        "--skip",
        String(skip),
        ...(from === undefined ? [] : ["--from", from]),
      ]);
      // Later pages read main's line from the first page's newest, so a landing between pages shifts none.
      from ??= read[0]?.hash;
      const at = read.findIndex((changeset) => changeset.hash === after);
      newer.push(...(at < 0 ? read : read.slice(0, at)));
      if (at >= 0 || read.length < page) {
        if (at < 0 && after !== null)
          return yield* new CursorLost({
            message: `Its cursor, changeset ${after}, is no changeset of ${prefix}'s history on main, so the changesets after it are unknown; it delivers from now.`,
          });
        return newer.reverse();
      }
    }
  });

  const delivered = Effect.fn("WatcherSources.monore.delivered")(function* (
    prefix: string,
    changeset: MonoreCli.MonoreChangeset,
  ) {
    const before = changeset.parents[0];
    if (before === undefined)
      return yield* Effect.die(new Error(`${changeset.hash} has no parent to diff against.`));
    const diff = yield* driver.cli.run({
      operation: "WatcherSources.monore.diff",
      cwd,
      args: ["diff", before, changeset.hash, folderOf(prefix)],
    });
    // Too long to name its paths: the subscription goes on from now, past it, once raised missed.
    if (diff.stdoutTruncated)
      return yield* new CursorLost({
        message: `Changeset ${changeset.hash}'s diff under ${prefix} is longer than the 16 MiB monore's output is read to, so its paths cannot be told; it delivers from now.`,
      });
    const time = Date.parse(changeset.date);
    if (Number.isNaN(time))
      return yield* Effect.die(
        new Error(`${changeset.hash}'s date, "${changeset.date}", is no date.`),
      );
    return {
      id: changeset.hash,
      source: origin,
      type: "monore.changed",
      subject: prefix,
      time: DateTime.formatIso(DateTime.makeUnsafe(time)),
      data: {
        ref: "main",
        before,
        after: changeset.hash,
        paths: changedPaths(diff.stdout),
        author: changeset.author,
        message: changeset.message,
      },
    } satisfies Delivered;
  });

  return source("monore", MonoreGroup, "changed", ({ filter, cursor }: Subscribed<Filter>) =>
    Stream.callback<Told, CursorLost>((queue) =>
      Effect.gen(function* () {
        // Each Get latest wakes the loop; one told while a check runs is not lost.
        let pulled = false;
        let wake: (() => void) | undefined;
        const remove = driver.onPull(() => {
          pulled = true;
          wake?.();
        });
        yield* Effect.addFinalizer(() => Effect.sync(remove));
        const waitForNext = Effect.gen(function* () {
          const every = yield* interval;
          const pull = Effect.callback<void>((resume) => {
            if (pulled) return resume(Effect.void);
            wake = () => resume(Effect.void);
            return Effect.sync(() => {
              wake = undefined;
            });
          });
          // An interval of zero turns the automatic fetch off: only a pull checks.
          yield* Duration.isZero(every)
            ? pull
            : Effect.timeoutOrElse(pull, { duration: every, orElse: () => Effect.void });
          pulled = false;
        });
        const failed = (cause: unknown) =>
          Effect.logWarning("The watchers' monore source could not read monore.", {
            under: filter.under,
            cause,
          });

        // From now: the prefix's newest changeset, read once monore answers, told as the start.
        let start: string | null | undefined = cursor === BEFORE_ANY ? null : cursor;
        while (start === undefined) {
          start = yield* log(filter.under, ["-n", "1"]).pipe(
            Effect.map((page): string | null => page[0]?.hash ?? null),
            Effect.catch((error) => Effect.as(failed(error), undefined)),
          );
          if (start === undefined) yield* waitForNext;
          else Queue.offerUnsafe(queue, passed(start ?? BEFORE_ANY));
        }
        let after: string | null = start;
        if (cursor === undefined) yield* waitForNext;
        for (;;) {
          // Each told as it is read, so a cursor lost at a later one ends past those before it.
          yield* since(filter.under, after).pipe(
            Effect.flatMap((changesets) =>
              Effect.forEach(
                changesets,
                (changeset) =>
                  Effect.map(delivered(filter.under, changeset), (event) => {
                    Queue.offerUnsafe(queue, event);
                    after = event.id;
                  }),
                { discard: true },
              ),
            ),
            // A cursor main's line does not hold ends the subscription: the runtime raises it missed.
            Effect.catchIf((error) => error._tag !== "CursorLost", failed),
          );
          yield* waitForNext;
        }
      }).pipe(
        // What the loop does not catch ends the subscription loudly: the runtime logs it and subscribes again.
        Effect.catchCause((cause) => Queue.failCause(queue, cause)),
        Effect.forkScoped,
      ),
    ),
  );
});
