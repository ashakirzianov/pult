// A Star's earlier conversation as the fold of its tab shows it
// (`src/stars/fold.tsx`), in the timeline's look: the user's messages in
// upstream's bubble and the Star's as upstream's replies, both through
// upstream's markdown, each tool call a muted line; and the divider between
// conversations, upstream's system divider. Rendered inside the view's own
// providers and router (`MountOptions.timelineHeader`), which upstream's
// markdown needs.
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MessageHeaderCaption } from "@t3tools/contracts/messageHeader";
import { MoonIcon, WrenchIcon } from "lucide-react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { MESSAGE_HEADING_LEVEL, MessageAuthorHeading } from "~/components/chat/TimelineRowParts";
import { TimelineSystemDivider } from "~/components/chat/TimelineSystemDivider";
import { cn } from "~/lib/utils";
import { MessageCaption } from "./MessageCaption.tsx";

/** One entry of a transcript, as the Pult plugin's transcript route serves it (`src/stars/plugin.ts`). */
export interface TranscriptEntry {
  readonly kind: "user" | "star" | "tool";
  readonly at: string;
  readonly text: string;
  /** A Star reply's message; null for any other entry and for a reply whose transcript names none. */
  readonly messageId: string | null;
  /** A user entry's header caption, its line cut from `text` by the plugin; null for none. */
  readonly caption: MessageHeaderCaption | null;
}

/** The reply a cited passage is being brought into view in (`src/stars/fold.tsx`), and where its body goes. */
export interface RevealTarget {
  readonly messageId: string;
  readonly body: (element: HTMLElement | null) => void;
}

/** Where the transcript's links resolve: the Star's folder on its environment, and the conversation's thread, through which a file chip opens (`openThreadFile`). */
interface Place {
  readonly environmentId: string;
  readonly cwd: string;
  readonly threadId: string;
}

function Entry({
  entry,
  next,
  place,
  target,
}: {
  entry: TranscriptEntry;
  next: TranscriptEntry | undefined;
  place: Place;
  target: RevealTarget | undefined;
}) {
  const environmentId = EnvironmentId.make(place.environmentId);
  const threadRef = { environmentId, threadId: ThreadId.make(place.threadId) };
  if (entry.kind === "user") {
    return (
      <div className="flex flex-col items-end gap-1 pb-4" title={entry.at}>
        {/* The transcripts are Pult's, as are the headers they keep. */}
        {entry.caption === null ? null : (
          <MessageCaption
            caption={entry.caption}
            extension="pult"
            environmentId={place.environmentId}
          />
        )}
        <div className="relative min-w-0 max-w-[80%] rounded-2xl bg-message p-3 text-message-foreground">
          <MessageAuthorHeading>
            {entry.caption === null ? "You" : (entry.caption.name ?? entry.caption.lead)}
          </MessageAuthorHeading>
          <ChatMarkdown
            text={entry.text}
            cwd={place.cwd}
            environmentId={environmentId}
            fileLinkThreadRef={threadRef}
            className="text-foreground"
            lineBreaks
            parseRawHtml={false}
            headingLevelOffset={MESSAGE_HEADING_LEVEL}
          />
        </div>
      </div>
    );
  }
  // The space a row leaves below it, as the timeline's: more before the user's next message.
  const space =
    next === undefined || next.kind === "user"
      ? "pb-4"
      : next.kind === "tool" && entry.kind === "tool"
        ? undefined
        : "pb-2";
  if (entry.kind === "star") {
    return (
      <div className={cn("relative min-w-0 px-1 py-0.5", space)} title={entry.at}>
        <MessageAuthorHeading>Star</MessageAuthorHeading>
        {/* The body alone, the heading apart, is where a cited passage resolves; focusable, as a live source is. */}
        <div
          ref={
            entry.messageId !== null && entry.messageId === target?.messageId
              ? target.body
              : undefined
          }
          tabIndex={-1}
          className="outline-none"
        >
          <ChatMarkdown
            text={entry.text}
            cwd={place.cwd}
            environmentId={environmentId}
            fileLinkThreadRef={threadRef}
            headingLevelOffset={MESSAGE_HEADING_LEVEL}
          />
        </div>
      </div>
    );
  }
  return (
    <div
      className={cn(
        "flex min-w-0 items-center gap-1.5 px-1 py-0.5 text-muted-foreground text-xs",
        space,
      )}
      title={entry.at}
    >
      <WrenchIcon aria-hidden className="size-3 shrink-0" />
      <span className="min-w-0 truncate">{entry.text}</span>
    </div>
  );
}

/** A transcript's entries in order, the reply `target` names handing it its body. */
export function TranscriptEntries({
  entries,
  environmentId,
  cwd,
  threadId,
  target,
}: {
  entries: ReadonlyArray<TranscriptEntry>;
  target?: RevealTarget | undefined;
} & Place) {
  const place = { environmentId, cwd, threadId };
  return entries.map((entry, index) => (
    <Entry
      // oxlint-disable-next-line react/no-array-index-key -- a transcript is fixed text, never reordered, and two entries may share a time.
      key={`${entry.at}-${index}`}
      entry={entry}
      next={entries[index + 1]}
      place={place}
      target={target}
    />
  ));
}

/** The divider after a conversation: "Fell asleep 14:32", with its environment while the page holds several. */
export function ConversationDivider({
  label,
  detail,
}: {
  label: string;
  detail?: string | undefined;
}) {
  return <TimelineSystemDivider label={label} detail={detail ?? null} icon={MoonIcon} />;
}
