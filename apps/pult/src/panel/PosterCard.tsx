import { getService, ICommandService } from "@codingame/monaco-vscode-api";
import { useSyncExternalStore } from "react";

import { starMarks, starStillUrl } from "../stars/mark.ts";
import { starById, starStore } from "../stars/model.ts";
import type { Star } from "../stars/stars.ts";
import { projectIconUri, threadProjectIcon, useProjectIcons } from "../threads/projectIcon.ts";
import { type ShellThread, threadStore } from "../threads/store.ts";
import { EnvironmentChip } from "./DraftCard.tsx";
import { JumpHint } from "./JumpHint.tsx";
import { type PanelPoster, posterName } from "./poster.ts";

/** Runs a workbench command, as a row's click does. */
export function run(command: string, ...args: unknown[]): void {
  void getService(ICommandService).then((commands) => commands.executeCommand(command, ...args));
}

const subscribeToThreads = (listener: () => void) => threadStore.subscribe(listener);
const threadsSnapshot = () => threadStore.get();

/** The poster's icon in the project's place: a Star's mark as its tab shows it, a thread's project's icon, a bare name's codicon. */
function PosterIcon({
  star,
  thread,
  codicon = "comment-discussion",
}: {
  star: Star | undefined;
  thread: ShellThread | undefined;
  codicon?: string;
}) {
  const marks = useSyncExternalStore(starMarks.subscribe, starMarks.get);
  useProjectIcons();
  if (star !== undefined)
    return <img className="pult-card-icon" src={starStillUrl(star, marks)} alt="" />;
  if (thread !== undefined)
    return (
      <img
        className="pult-card-icon"
        src={projectIconUri(threadProjectIcon(thread)).toString(true)}
        alt=""
      />
    );
  return <i className={`codicon codicon-${codicon} pult-card-icon`} aria-hidden />;
}

/**
 * A row posted for the user, an extension's or a secret's, in a thread
 * card's look: its poster in the project's place, a Star's mark and name
 * with its channel but its default one, or the posting thread's project icon and
 * title, the row's own `icon` in the poster's place where it has one, its environment's chip while there are several, its `slot` where a
 * thread's status sits (its status, giving way to its actions on hover), and
 * its title. A click, or Enter, runs `onOpen`.
 */
export function PosterCard({
  environmentId,
  poster,
  environment,
  rowKey,
  title,
  icon,
  settled = false,
  slot,
  onOpen,
}: {
  environmentId: string;
  poster: PanelPoster;
  environment: string | undefined;
  rowKey: string;
  title: string;
  icon?: React.ReactNode;
  settled?: boolean;
  slot: React.ReactNode;
  onOpen: () => void;
}) {
  useSyncExternalStore(starStore.subscribe, starStore.get);
  const { threads } = useSyncExternalStore(subscribeToThreads, threadsSnapshot);
  const star = "star" in poster ? starById(poster.star) : undefined;
  const thread =
    "thread" in poster
      ? threads.find((each) => each.environmentId === environmentId && each.id === poster.thread)
      : undefined;
  const name = posterName({ environmentId, poster }, starById, () => thread?.title);
  return (
    <li className={`pult-card${settled ? " pult-card-settled" : ""}`}>
      {/* A button by role, as a thread's card: its actions are buttons inside it. */}
      <div
        role="button"
        tabIndex={0}
        className="pult-card-select"
        title={title}
        onClick={onOpen}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " "))
            return;
          event.preventDefault();
          onOpen();
        }}
      >
        <span className="pult-card-top">
          {icon === undefined ? (
            <PosterIcon
              star={star}
              thread={thread}
              {...("label" in poster ? { codicon: poster.icon } : {})}
            />
          ) : (
            <span className="pult-card-icon pult-card-own-icon">{icon}</span>
          )}
          <span className="pult-card-project">{name}</span>
          <EnvironmentChip label={environment} />
          {slot}
        </span>
        <span className="pult-card-title">{title}</span>
        <JumpHint rowKey={rowKey} />
      </div>
    </li>
  );
}
