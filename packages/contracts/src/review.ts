import * as Schema from "effect/Schema";
import {
  GitRefName,
  NonBlankString,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { GitCommandError } from "./git.ts";
import { VcsError } from "./vcs.ts";

// An object id or HEAD, never an option-looking ref, since it is passed to git as a revision.
const ReviewMergeBase = Schema.String.check(
  Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64}|HEAD)$/),
);

export const ReviewDiffChangeType = Schema.Literals([
  "change",
  "rename-pure",
  "rename-changed",
  "new",
  "deleted",
]);
export type ReviewDiffChangeType = typeof ReviewDiffChangeType.Type;

const ReviewDiffFileInput = Schema.Struct({
  path: Schema.NonEmptyString,
  previousPath: Schema.NullOr(Schema.NonEmptyString),
  sourceKind: Schema.Literals(["working-tree", "branch-range", "commit"]),
  // The preview's change type; the server still confirms a tracked path before relying on it.
  changeType: Schema.optionalKey(ReviewDiffChangeType),
});
export type ReviewDiffFileInput = typeof ReviewDiffFileInput.Type;

export const REVIEW_FILE_GROUP_LIMIT = 32;

export const ReviewDiffPreviewInput = Schema.Struct({
  cwd: NonBlankString,
  baseRef: Schema.optional(GitRefName),
  // A branch-range file read reuses its preview's merge base instead of resolving it again.
  mergeBase: Schema.optionalKey(ReviewMergeBase),
  commitSha: Schema.optional(TrimmedNonEmptyString),
  ignoreWhitespace: Schema.optionalKey(Schema.Boolean),
  sourceKind: Schema.optionalKey(Schema.Literals(["working-tree", "branch-range"])),
  trackedOnly: Schema.optionalKey(Schema.Boolean),
  /** From a trackedOnly result, so the complete read adds only the untracked files. */
  completionToken: Schema.optionalKey(Schema.String),
  /** Opt into delta completion responses instead of resending tracked files. */
  completionDelta: Schema.optionalKey(Schema.Boolean),
  /** Attach per-file content fingerprints so patch caches survive unchanged refreshes. */
  includeFileFingerprints: Schema.optionalKey(Schema.Boolean),
  metadataOnly: Schema.optionalKey(Schema.Boolean),
  file: Schema.optionalKey(ReviewDiffFileInput),
  /**
   * Files of one comparison, answered with one source each. A file with no source in the answer
   * needs a read of its own. Send it only to a server with the `reviewFileGroups` capability:
   * others ignore it and diff everything.
   */
  files: Schema.optionalKey(
    Schema.Array(ReviewDiffFileInput).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(REVIEW_FILE_GROUP_LIMIT),
    ),
  ),
});
export type ReviewDiffPreviewInput = typeof ReviewDiffPreviewInput.Type;

export const ReviewBranchCommitsInput = Schema.Struct({
  cwd: NonBlankString,
  baseRef: Schema.optional(GitRefName),
});
export type ReviewBranchCommitsInput = typeof ReviewBranchCommitsInput.Type;

export const ReviewBranchCommitsResult = Schema.Struct({
  commits: Schema.Array(
    Schema.Struct({
      sha: Schema.String,
      subject: Schema.String,
      committedAt: Schema.String,
    }),
  ),
  truncated: Schema.Boolean,
});
export type ReviewBranchCommitsResult = typeof ReviewBranchCommitsResult.Type;

export const ReviewDiffPreviewSourceKind = Schema.Literals([
  "working-tree",
  "branch-range",
  "commit",
]);
export type ReviewDiffPreviewSourceKind = typeof ReviewDiffPreviewSourceKind.Type;

export const ReviewDiffFileStat = Schema.Struct({
  path: Schema.String,
  previousPath: Schema.NullOr(Schema.String),
  // Older servers omit it.
  changeType: Schema.optionalKey(ReviewDiffChangeType),
  additions: Schema.Number,
  deletions: Schema.Number,
  // Content identity for patch cache invalidation; present only when requested.
  fingerprint: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ReviewDiffFileStat = typeof ReviewDiffFileStat.Type;

export const ReviewDiffPreviewSource = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: ReviewDiffPreviewSourceKind,
  title: TrimmedNonEmptyString,
  commitSubject: Schema.optionalKey(TrimmedNonEmptyString),
  baseRef: Schema.NullOr(GitRefName),
  headRef: Schema.NullOr(GitRefName),
  // Branch-range only; older servers omit it.
  mergeBase: Schema.optionalKey(ReviewMergeBase),
  diff: Schema.String,
  diffHash: TrimmedNonEmptyString,
  truncated: Schema.Boolean,
  patchesDeferred: Schema.optionalKey(Schema.Boolean),
  files: Schema.optionalKey(Schema.Array(ReviewDiffFileStat)),
});
export type ReviewDiffPreviewSource = typeof ReviewDiffPreviewSource.Type;

export const ReviewDiffFileContentsInput = Schema.Struct({
  cwd: NonBlankString,
  sourceKind: ReviewDiffPreviewSourceKind,
  changeType: ReviewDiffChangeType,
  baseRef: Schema.NullOr(GitRefName),
  headRef: Schema.NullOr(GitRefName),
  oldPath: Schema.NonEmptyString,
  newPath: Schema.NonEmptyString,
});
export type ReviewDiffFileContentsInput = typeof ReviewDiffFileContentsInput.Type;

export const ReviewDiffFileContentsResult = Schema.Struct({
  oldContents: Schema.String,
  newContents: Schema.String,
});
export type ReviewDiffFileContentsResult = typeof ReviewDiffFileContentsResult.Type;

export const ReviewDiffPreviewResult = Schema.Struct({
  cwd: NonBlankString,
  generatedAt: Schema.DateTimeUtc,
  sources: Schema.Array(ReviewDiffPreviewSource),
  incomplete: Schema.optionalKey(Schema.Boolean),
  completionToken: Schema.optionalKey(Schema.String),
  completionMode: Schema.optionalKey(Schema.Literals(["unchanged", "append-files"])),
});
export type ReviewDiffPreviewResult = typeof ReviewDiffPreviewResult.Type;

export const ReviewDiffPreviewError = Schema.Union([VcsError, GitCommandError]);
export type ReviewDiffPreviewError = typeof ReviewDiffPreviewError.Type;

// Pult: a checkout's commit history and its refs, for the shell's Source Control
// Graph (monore `pult/tasks/scm-history.task`); a commit's files and their two sides
// are `getDiffPreview` with `commitSha` and `getDiffFileContents` with `commit`.

/** The most commits one page of `review.getLog` holds. */
export const REVIEW_LOG_MAX_LIMIT = 500;

/**
 * A page of the commits reachable from `refs`, in topological order, newest
 * first: `skip` commits of the walk passed over, then at most `limit`.
 */
export const ReviewLogInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  /** What the walk starts from, refs or commit shas as `git log` takes them; at least one. */
  refs: Schema.NonEmptyArray(TrimmedNonEmptyString),
  /** The page's cursor: how many commits of the walk come before it. */
  skip: Schema.optional(NonNegativeInt),
  /** Defaults to 50. */
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(REVIEW_LOG_MAX_LIMIT))),
});
export type ReviewLogInput = typeof ReviewLogInput.Type;

export const ReviewLogCommit = Schema.Struct({
  sha: TrimmedNonEmptyString,
  /** First parent first; none for a root commit. */
  parents: Schema.Array(TrimmedNonEmptyString),
  subject: Schema.String,
  /** The whole message, its subject included. */
  message: Schema.String,
  authorName: Schema.String,
  authorEmail: Schema.String,
  /** ISO 8601, the author's date. */
  authoredAt: Schema.String,
  /** The full names of the branches, remote branches and tags at the commit (`refs/heads/main`). */
  refs: Schema.Array(TrimmedNonEmptyString),
});
export type ReviewLogCommit = typeof ReviewLogCommit.Type;

export const ReviewLogResult = Schema.Struct({
  commits: Schema.Array(ReviewLogCommit),
});
export type ReviewLogResult = typeof ReviewLogResult.Type;

export const ReviewRefsInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
});
export type ReviewRefsInput = typeof ReviewRefsInput.Type;

/** A checkout's HEAD and its branches, remote branches and tags, each with the commit it is at. */
export const ReviewRefsResult = Schema.Struct({
  head: Schema.Struct({
    /** The branch HEAD names (`refs/heads/main`); null when detached. */
    ref: Schema.NullOr(TrimmedNonEmptyString),
    /** Null before the first commit. */
    sha: Schema.NullOr(TrimmedNonEmptyString),
  }),
  /** Symbolic refs (`refs/remotes/origin/HEAD`) left out; a tag at the commit it peels to. */
  refs: Schema.Array(
    Schema.Struct({
      name: TrimmedNonEmptyString,
      sha: TrimmedNonEmptyString,
      /** A branch's upstream (`refs/remotes/origin/main`), null when it has none. */
      upstream: Schema.NullOr(TrimmedNonEmptyString),
    }),
  ),
});
export type ReviewRefsResult = typeof ReviewRefsResult.Type;
