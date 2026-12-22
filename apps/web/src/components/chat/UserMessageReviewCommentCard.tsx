import { use } from "react";
import { useMessages } from "gt-react";
import { FileDiff } from "@pierre/diffs/react";
import {
  isUserAuthoredReviewComment,
  resolveReviewCommentSectionTitle,
} from "@t3tools/shared/reviewCommentFormat";
import { useRenderedAppearance } from "../../hooks/useTheme";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import diffThemeCss from "../../lib/diffTheme.css?inline";
import { getRenderablePatch, useDiffThemeName, resolveFileDiffPath } from "../../lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "../../lib/syntaxHighlighting";
import ChatMarkdown from "../ChatMarkdown";
import type { MarkdownExtensions } from "../../markdown/wordsHast";
import { reviewCommentRangeText, reviewCommentSectionText } from "~/lib/composerContextRecords";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import {
  buildReviewCommentRenderablePatch,
  formatReviewCommentFence,
  type ReviewCommentContext,
} from "../../reviewCommentContext";
import { useRightPanelStore } from "../../rightPanelStore";
import { TimelineRowCtx } from "./timelineRowContext";

const USER_MESSAGE_MARKDOWN: MarkdownExtensions = { userMessage: true, leadingWhitespace: true };

export default function UserMessageReviewCommentCard({
  comment,
}: {
  comment: ReviewCommentContext;
}) {
  const m = useMessages();
  const renderedAppearance = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(renderedAppearance);
  const ctx = use(TimelineRowCtx);
  const patch = buildReviewCommentRenderablePatch(comment);
  const renderablePatch = getRenderablePatch(patch, `review-comment:${comment.id}`, undefined, m);
  const sectionTitle = resolveReviewCommentSectionTitle(comment);

  // Pult's hook point: a file comment's path and lines open its lines, which Pult's shell selects.
  const threadRef = ctx.threadRef;
  const openLines =
    threadRef && comment.sectionId.startsWith("file:")
      ? () =>
          useRightPanelStore
            .getState()
            .openFile(
              threadRef,
              comment.filePath,
              comment.startIndex + 1,
              undefined,
              comment.endIndex + 1,
            )
      : undefined;
  const header = (
    <>
      <span className="block text-xs font-medium text-foreground">
        {formatWorkspaceRelativePath(comment.filePath, ctx.workspaceRoot)}
      </span>
      <span className="block text-2xs text-muted-foreground">
        {reviewCommentSectionText(sectionTitle, m)} ·{" "}
        {reviewCommentRangeText(comment.rangeLabel, m)}
      </span>
    </>
  );

  return (
    <div className="space-y-2 rounded-lg border border-border/70 bg-background/70 p-3">
      {openLines ? (
        <button
          type="button"
          className="block space-y-1 text-left hover:[&>span:first-child]:underline"
          onClick={openLines}
        >
          {header}
        </button>
      ) : (
        <div className="space-y-1">{header}</div>
      )}
      {comment.text.length > 0 && (
        <div className="wrap-break-word text-sm">
          <ChatMarkdown
            text={comment.text}
            cwd={ctx.markdownCwd}
            threadRef={ctx.threadRef ?? undefined}
            skills={ctx.skills}
            parseRawHtml={false}
            lineBreaks
            extensions={isUserAuthoredReviewComment(comment) ? USER_MESSAGE_MARKDOWN : undefined}
          />
        </div>
      )}
      {patch.length === 0 && comment.diff.trim().length > 0 && (
        <ChatMarkdown
          text={formatReviewCommentFence(comment.fenceLanguage ?? "diff", comment.diff)}
          cwd={ctx.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          skills={ctx.skills}
          className="text-foreground"
        />
      )}
      {renderablePatch?.kind === "files" && (
        <DiffWorkerPoolProvider>
          {renderablePatch.files.map((fileDiff) => (
            <FileDiff
              key={resolveFileDiffPath(fileDiff)}
              fileDiff={fileDiff}
              options={{
                collapsed: false,
                diffStyle: "unified",
                theme: diffThemeName,
                themeType: renderedAppearance,
                preferredHighlighter: PREFERRED_HIGHLIGHTER,
                unsafeCSS: diffThemeCss,
              }}
            />
          ))}
        </DiffWorkerPoolProvider>
      )}
      {renderablePatch?.kind === "raw" && (
        <pre className="overflow-x-auto rounded-md bg-muted/40 p-2 text-xs">
          {renderablePatch.text}
        </pre>
      )}
    </div>
  );
}
