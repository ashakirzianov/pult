// The shell's citations of files and diffs into a composer (`src/composer/cite.ts`):
// upstream's file and diff comments, the draft context records its agent and its
// timeline already read (`reviewCommentContext.ts`).
import { requestReviewCommentFocus } from "~/components/chat/ComposerCitationBlock";
import { nextFileCommentId } from "~/components/files/fileCommentAnnotations";
import { useComposerDraftStore } from "~/composerDraftStore";
import { reviewCommentContextReference } from "~/lib/composerContextRecords";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { buildFileReviewComment, type ReviewCommentContext } from "~/reviewCommentContext";
import { type ComposerTarget, composerKey } from "./drafts.ts";

/** A file's lines to cite: its path as the agent should read it, the lines, one-based and inclusive, and the file's text. */
export interface FileLines {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly contents: string;
}

/**
 * Adds the lines to the composer as upstream's file comment with no comment yet, its
 * block (`ComposerCitationBlock.tsx`) on a line of its own at the message's
 * end, since the composer's caret means nothing from a file, and taking
 * focus in the composer in sight; false when the composer is not there to
 * take it.
 */
export function citeFileLines(target: ComposerTarget, lines: FileLines): boolean {
  return cite(
    target,
    buildFileReviewComment({
      id: nextFileCommentId(),
      filePath: lines.path,
      startLine: lines.startLine,
      endLine: lines.endLine,
      text: "",
      contents: lines.contents,
    }),
  );
}

/** A passage of a file's rendered preview to cite: the file's path as `FileLines` has it, the source lines it came from, and its text as the preview shows it. */
export interface Passage {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
  /** What the citation's comment starts with: the key typed on the selection ("Type to cite"). */
  readonly comment?: string;
}

/**
 * Adds the passage as `citeFileLines` adds lines, as upstream's file comment
 * of its source lines quoting the passage's text, not theirs, under its own
 * section title, so the agent and the reader see what was read.
 */
export function citePassage(target: ComposerTarget, passage: Passage): boolean {
  return cite(target, {
    ...buildFileReviewComment({
      id: nextFileCommentId(),
      filePath: passage.path,
      startLine: passage.startLine,
      endLine: passage.endLine,
      text: passage.comment ?? "",
      contents: "",
    }),
    sectionTitle: "Preview selection",
    diff: passage.text,
    fenceLanguage: "text",
  });
}

/** A selection in a browser tab to cite: its source, the project file's path as `FileLines` has it or the page's URL (`src/preview/citeSource.ts`), and its text as the page shows it. */
export interface BrowserSelection {
  readonly path: string;
  readonly text: string;
}

/**
 * Adds the selection as `citeFileLines` adds lines, as upstream's review
 * comment of no lines, "Browser selection" over the range "page" (0-0), the
 * quote its text: the agent reads that it came from a page whose scripts ran
 * and maps to no source lines. Its block's path opens the file, or refuses a
 * URL (`src/threads/files.ts`).
 */
export function citeBrowserSelection(target: ComposerTarget, selection: BrowserSelection): boolean {
  return cite(target, {
    id: nextFileCommentId(),
    // The record's section id holds 255 characters (`ReviewCommentContextRecord`); a page's URL may hold more.
    sectionId: `browser:${selection.path}`.slice(0, 255),
    sectionTitle: "Browser selection",
    filePath: selection.path,
    startIndex: 0,
    endIndex: 0,
    rangeLabel: "page",
    text: "",
    diff: selection.text,
    fenceLanguage: "text",
  });
}

/** A diff's lines to cite: the file's path as the agent should read it, the diff's source as upstream labels it, and the excerpt (`src/composer/diffExcerpt.ts`). */
export interface DiffLines {
  readonly path: string;
  readonly source: "Changes" | "Uncommitted";
  readonly side: "additions" | "deletions";
  readonly startLine: number;
  readonly endLine: number;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly rangeLabel: string;
  readonly diff: string;
}

/** Adds the lines to the composer as upstream's diff comment, as `citeFileLines` adds a file's. */
export function citeDiffLines(target: ComposerTarget, lines: DiffLines): boolean {
  return cite(target, {
    id: nextFileCommentId(),
    sectionId: `diff:${lines.source}`,
    sectionTitle: lines.source,
    filePath: lines.path,
    startIndex: lines.startIndex,
    endIndex: lines.endIndex,
    rangeLabel: lines.rangeLabel,
    text: "",
    diff: lines.diff,
    fenceLanguage: "diff",
    selection: {
      start: lines.startLine,
      side: lines.side,
      end: lines.endLine,
      endSide: lines.side,
    },
  });
}

function cite(target: ComposerTarget, comment: ReviewCommentContext): boolean {
  const key = composerKey(target);
  if (key === null) return false;
  const store = useComposerDraftStore.getState();
  const prompt = (store.getComposerDraft(key)?.prompt ?? "").trimEnd();
  requestReviewCommentFocus(comment.id);
  store.addReviewComment(key, comment, { appendReference: false });
  const reference = formatInlineContextReference(reviewCommentContextReference(comment));
  store.setPrompt(key, `${prompt}${prompt === "" ? "" : "\n"}${reference}\n`);
  return true;
}
