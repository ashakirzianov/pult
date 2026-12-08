import type { Context } from "@pult/watcher";

/** A thread as `pult.threads.get` gives it. */
export type Thread = NonNullable<Awaited<ReturnType<Context["pult"]["threads"]["get"]>>>;

/** The statuses of a thread whose run is still going: a message sent to it waits behind that run. */
const WORKING: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

/**
 * Whether a message at `now`, an ISO instant, goes to `thread` rather than to a fresh thread: while
 * it works, or while its prompt cache is warm, unless it was deleted. A cache whose expiry the server
 * does not know is cold.
 */
export const usable = (thread: Thread, now: string): boolean =>
  thread.deletedAt === null &&
  (WORKING.has(thread.status) ||
    (thread.promptCacheExpiresAt !== null &&
      Date.parse(thread.promptCacheExpiresAt) > Date.parse(now)));
