// The rule a path the thread view names opens by (`pult/decisions`,
// `thread-path-resolution`), apart from the workbench so
// `node --test src/files/resolve.test.ts` can run it; `openThreadFile`
// (`src/threads/files.ts`) runs it on the thread's environment.
import { type Checkout, checkoutName } from "../changes/checkouts.ts";
import { joinPath, locate, toUriPath } from "./paths.ts";

/** A file the server's index found for the key: its checkout, its path in it, and its `pult:` URI path. */
export interface Candidate {
  readonly checkout: Checkout;
  readonly relativePath: string;
  readonly path: string;
}

export type Resolution =
  /** The file to open, as a `pult:` URI path. */
  | { readonly kind: "open"; readonly path: string }
  /** Several files end with the key: the user picks, the thread's project's checkouts first. */
  | { readonly kind: "pick"; readonly key: string; readonly candidates: ReadonlyArray<Candidate> }
  /** An absolute path under no checkout of the environment that names no file on its host, nor one in its kept monore checkout. */
  | { readonly kind: "outside" }
  /** No file ends with the key; `failed` when a search failed: how many of how many, and the first one's message. */
  | {
      readonly kind: "missing";
      readonly key: string;
      readonly failed:
        | { readonly count: number; readonly of: number; readonly first: string }
        | undefined;
    };

export interface ResolveInput {
  /** As the view names it: relative to the thread's checkout, or an absolute host path. */
  readonly path: string;
  /** The thread's checkout as a host path, its worktree else its project's root; null when the store knows neither. */
  readonly checkoutRoot: string | null;
  /** The thread's project, whose checkouts a pick lists first. */
  readonly projectId: string;
  /** Every checkout of the thread's environment (`checkoutsOf`). */
  readonly checkouts: ReadonlyArray<Checkout>;
  /** The environment's kept monore checkout of `/` as a host path (`src/changes/kept.ts`); null when it keeps none. */
  readonly monoreRoot: string | null;
  /** Whether a `pult:` URI path is there; a failure counts as not. */
  readonly exists: (path: string) => Promise<boolean>;
  /** The server's index of a checkout searched for the key (`projects.searchEntries`): entries' paths relative to its root. */
  readonly search: (checkout: Checkout, key: string) => Promise<ReadonlyArray<string>>;
}

/** How many checkouts' indexes a resolution searches at once. */
export const SEARCHES_AT_ONCE = 16;

/** An absolute host path, POSIX or Windows. */
export const ABSOLUTE = /^(\/|[A-Za-z]:[\\/])/;

/**
 * Where a path the thread view names opens: the literal path in the thread's
 * checkout when it is there; else the files whose path ends with it, whole
 * segments, in the thread's checkout through the server's index, only with
 * none there in the environment's projects' roots, and only with none there
 * in its other threads' worktrees, one opening, several a pick; an absolute
 * path under no checkout opens in place when the host has it
 * (`pult/decisions`, `files-outside-projects`), else as the file it names
 * in the kept monore checkout read from the monore root (`/owner/track/x.md`),
 * with no search, there being no checkout to search.
 */
export async function resolveThreadPath(input: ResolveInput): Promise<Resolution> {
  const own = input.checkoutRoot === null ? undefined : toUriPath(input.checkoutRoot);
  const roots = [
    ...input.checkouts.map((checkout) => toUriPath(checkout.root)),
    ...(own === undefined ? [] : [own]),
  ];
  let key: string;
  let literal: string | undefined;
  if (ABSOLUTE.test(input.path)) {
    literal = toUriPath(input.path);
    const located = locate(roots, literal);
    if (located === undefined) {
      const monore =
        input.monoreRoot === null
          ? undefined
          : joinPath(toUriPath(input.monoreRoot), literal.slice(1));
      // Asked together, so a turn's paths still go in one metadata call; the host's file wins.
      const [onHost, inMonore] = await Promise.all([
        input.exists(literal),
        monore === undefined ? false : input.exists(monore),
      ]);
      if (onHost) return { kind: "open", path: literal };
      return monore !== undefined && inMonore
        ? { kind: "open", path: monore }
        : { kind: "outside" };
    }
    key = located.relativePath;
  } else {
    key = input.path.replace(/^(\.\/)+/, "");
    literal = own === undefined ? undefined : joinPath(own, key);
  }
  if (literal !== undefined && (await input.exists(literal)))
    return { kind: "open", path: literal };
  if (key === "") return { kind: "missing", key: input.path, failed: undefined };

  const failures: Array<string> = [];
  const searchOne = async (checkout: Checkout): Promise<ReadonlyArray<Candidate>> => {
    try {
      const entries = await input.search(checkout, key);
      const root = toUriPath(checkout.root);
      return entries
        .filter((entry) => endsWithKey(entry, key))
        .map((relativePath) => ({
          checkout,
          relativePath,
          path: joinPath(root, relativePath),
        }));
    } catch (error) {
      // A checkout whose root is gone (a deleted worktree's project) holds no files.
      if (rootGone(error)) return [];
      failures.push(error instanceof Error ? error.message : String(error));
      return [];
    }
  };
  // So many at a time: the server builds a cold checkout's index on its first search, and builds
  // started together for tens of checkouts contend until most wait out its 15 s scan timeout and
  // answer from a scan unfinished, which can miss (`pult/tasks/bare-task-chips-open-nothing.task`).
  const searched = async (checkouts: ReadonlyArray<Checkout>) => {
    const found: Array<ReadonlyArray<Candidate>> = [];
    let next = 0;
    const worker = async () => {
      while (next < checkouts.length) {
        const index = next++;
        found[index] = await searchOne(checkouts[index]!);
      }
    };
    await Promise.all(Array.from({ length: Math.min(SEARCHES_AT_ONCE, checkouts.length) }, worker));
    return found.flat();
  };
  const isOwn = (checkout: Checkout) => own !== undefined && toUriPath(checkout.root) === own;
  const ownCheckout = input.checkouts.find(isOwn);
  let searches = 0;
  if (ownCheckout !== undefined) {
    searches += 1;
    const found = await searched([ownCheckout]);
    if (found.length > 0) return chosen(key, found);
  }
  // The projects' roots before the threads' worktrees, copies of them: a worktree is searched only when no root has the key.
  const others = input.checkouts.filter((checkout) => !isOwn(checkout));
  for (const tier of [
    others.filter((checkout) => checkout.worktree === null),
    others.filter((checkout) => checkout.worktree !== null),
  ]) {
    searches += tier.length;
    const found = await searched(tier);
    if (found.length > 0) return chosen(key, ordered(found, input.projectId));
  }
  return {
    kind: "missing",
    key,
    failed:
      failures[0] === undefined
        ? undefined
        : { count: failures.length, of: searches, first: failures[0] },
  };
}

/** Whether a search failed because its checkout's root is not there, the server's `workspace_root_not_found`. */
function rootGone(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "failure" in error &&
    error.failure === "workspace_root_not_found"
  );
}

/** Whether an index entry is the key, or ends with it after a `/`: `files/paths.ts` is `src/files/paths.ts`, not `profiles/paths.ts`. */
export function endsWithKey(entry: string, key: string): boolean {
  return entry === key || entry.endsWith(`/${key}`);
}

function chosen(key: string, candidates: ReadonlyArray<Candidate>): Resolution {
  const [only] = candidates;
  return candidates.length === 1 && only !== undefined
    ? { kind: "open", path: only.path }
    : { kind: "pick", key, candidates };
}

/** The thread's project's checkouts first, then the others by name, each checkout's files in the index's order. */
function ordered(
  candidates: ReadonlyArray<Candidate>,
  projectId: string,
): ReadonlyArray<Candidate> {
  const rank = (candidate: Candidate) => (candidate.checkout.projectId === projectId ? 0 : 1);
  return candidates.toSorted(
    (left, right) =>
      rank(left) - rank(right) ||
      checkoutName(left.checkout).localeCompare(checkoutName(right.checkout)),
  );
}
