import { getService, ICommandService } from "@codingame/monaco-vscode-api";
import { request } from "@t3tools/client-runtime/rpc";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { lazy, Suspense, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { connection } from "../connection/index.ts";
import { BarTip } from "../threads/barEntries.tsx";
import { draftCreates, type PaneTarget, ThreadContent } from "../threads/pane.tsx";
import { threadStore } from "../threads/store.ts";
import { keptCitation } from "./citation.ts";
import { revealInFold } from "./foldState.ts";
import {
  type ChannelTab,
  channelModel,
  starById,
  starStore,
  type StarTarget,
  starTarget,
  starWakeModel,
} from "./model.ts";
import { conversationOpening, starName } from "./stars.ts";
import "./stars.css";

// With the view, whose markdown its transcripts render with.
const StarFold = lazy(() => import("./fold.tsx"));

const subscribeToConnection = (listener: () => void) => connection.onDidChange(listener);
const environmentsSnapshot = () => connection.environments;
const subscribeToThreads = (listener: () => void) => threadStore.subscribe(listener);
const threadsSnapshot = () => threadStore.get();

const sameTarget = (left: StarTarget | undefined, right: StarTarget | undefined) =>
  JSON.stringify(left) === JSON.stringify(right);

/**
 * After a draft of the Star's channel woke it in a fresh conversation: its
 * plugin tells the channel of a model choice it cannot serve, as a wake by
 * message does, at the mode the draft woke it at. The draft took the model
 * it shows, the choice the plugin resolved for it, unless one was picked in
 * it; the answer is not used.
 */
async function afterDraftWake(
  starId: string,
  environmentId: string,
  threadId: string,
  channel: string,
) {
  try {
    const projection = await connection.run(
      environmentId,
      request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, {
        threadId: ThreadId.make(threadId),
      }),
    );
    await starWakeModel(starId, environmentId, projection.thread.runtimeMode, channel);
  } catch (error) {
    console.warn("[pult-shell] the Star's woken conversation could not be read", error);
  }
}

/** The Star the page holds by `starId`, which a draft of it mounted needs: loud where it is gone. */
function heldStar(starId: string) {
  const star = starById(starId);
  if (star === undefined) throw new Error(`The page holds no Star ${starId}.`);
  return star;
}

/** The header of a message starting a conversation in `channel` (`conversationOpening`), as the view's draft send reads it. */
const openingOf = (channel: () => string) => ({
  get: () => conversationOpening(channel()),
  subscribe: starStore.subscribe,
});

/**
 * How the Star's composer reads, in its tab and in the composer strip under
 * its files: asleep, its draft rests where a thread's composer sits, under
 * the fold, without upstream's hero, which asks what to build in a project
 * and offers to start without one; awake or asleep, it addresses the Star,
 * "Message Star", or its name once it has one; and its draft, its default
 * channel's, takes the model a wake by message into that channel takes on
 * the home it wakes in, the Star's choice else its last conversation's,
 * rather than the one last picked in any thread, its message opens with the
 * channel's line, and its send tells the plugin (`afterDraftWake`).
 */
export function starComposerOptions(starId: string) {
  const draftModel = {
    get: () => {
      const star = starById(starId);
      const target = star === undefined ? undefined : starTarget(star);
      return target?.kind !== "draft"
        ? null
        : (star?.homes.find(
            (home) =>
              home.environmentId === target.environmentId && home.projectId === target.projectId,
          )?.model ?? null);
    },
    subscribe: starStore.subscribe,
  };
  return {
    draftHero: false,
    placeholder: {
      get: () => `Message ${starName(starById(starId) ?? { name: "" })}`,
      subscribe: starStore.subscribe,
    },
    draftModel,
    creationHeader: openingOf(() => heldStar(starId).defaultChannel),
    draftSent: (environmentId: string, threadId: string) =>
      void afterDraftWake(starId, environmentId, threadId, heldStar(starId).defaultChannel),
  };
}

/**
 * The Star's tab: one scroller, the fold of its earlier conversations at the
 * top of the timeline (`fold.tsx`, rendered by the view into the element its
 * timeline places there), then its current conversation's view, mounted as the
 * thread pane mounts a thread on its environment, or while the Star sleeps
 * its project's draft (`new-thread-draft`'s), in the home it wakes in
 * (`starTarget`). Writing to the draft wakes the Star: the view stays
 * mounted as the thread it creates, which becomes the current conversation,
 * whether the view or the store names the thread first; told by the store,
 * the view goes to the thread at once (`ThreadContent`, `MountedView.follow`)
 * rather than wait to go there itself. Any other change of what the Star
 * shows (it falls asleep, another page woke it) mounts the view again on it.
 */
export function StarContent({
  starId,
  channel,
}: {
  starId: string;
  channel?: ChannelTab | undefined;
}) {
  const star = useSyncExternalStore(starStore.subscribe, () => starById(starId));
  // Where a sleeping Star wakes depends on which environments the page holds.
  useSyncExternalStore(subscribeToConnection, environmentsSnapshot);
  const target = star === undefined ? undefined : starTarget(star, channel);
  const [options] = useState(() => ({
    ...starComposerOptions(starId),
    // Its earlier conversations have no route: a citation of one stays in the tab, its passage brought into view in the fold.
    consumesCitation: async (citation: AssistantCitation) => {
      if (channel) return undefined;
      const kept = await keptCitation(starId, citation);
      if (kept === undefined) return undefined;
      return (signal: AbortSignal) =>
        kept === "unshown"
          ? Promise.resolve("unshown" as const)
          : revealInFold(starId, kept, citation, signal);
    },
    timelineHeader: {
      element: document.createElement("div"),
      content: (
        <Suspense fallback={null}>
          <StarFold starId={starId} channel={channel} />
        </Suspense>
      ),
    },
  }));
  const asleep = target?.kind === "draft";
  const draftOptions = useMemo(
    () =>
      channel && asleep
        ? {
            draftModel: channelModel(starId, channel.environmentId, channel.slug),
            creationHeader: openingOf(() => channel.slug),
            draftSent: (environmentId: string, threadId: string) =>
              void afterDraftWake(starId, environmentId, threadId, channel.slug),
          }
        : undefined,
    [asleep, starId, channel],
  );
  // The view's mount: a new generation for a new target, but for the thread the draft became, which the view shows already.
  const mount = useRef<{
    target: StarTarget | undefined;
    generation: number;
    promoted?: { environmentId: string; threadId: string };
  }>({
    target: undefined,
    generation: 0,
  });
  // oxlint-disable react/refs -- the mount's generation is derived during render from the target it last saw, so a change of target and the render showing it are one.
  if (target !== undefined && !sameTarget(target, mount.current.target)) {
    const { promoted, generation, target: shown } = mount.current;
    // The store may bring the thread before the view names it, or after.
    const adopted =
      target.kind === "thread" &&
      ((promoted?.environmentId === target.environmentId &&
        promoted.threadId === target.threadId) ||
        (shown?.kind === "draft" && draftCreates(shown, target.environmentId, target.threadId)));
    mount.current = { target, generation: adopted ? generation : generation + 1 };
  }
  if (star === undefined) return <div className="pult-thread-empty">Reading your Star…</div>;
  if (target === undefined) {
    return (
      <div className="pult-thread-empty">
        Not connected to your Star's environment. Run “Pult: Connect to Environment”.
      </div>
    );
  }
  const paneTarget: PaneTarget = target;
  return (
    <ThreadContent
      target={paneTarget}
      generation={mount.current.generation}
      onPromoted={(environmentId, threadId) => {
        mount.current.promoted = { environmentId, threadId };
      }}
      options={{ ...options, ...draftOptions }}
      // oxlint-disable-next-line react/no-unstable-nested-components -- a render prop the pane calls with the bar's element, not a component type.
      barEntries={(bar) => <StarBarEntries bar={bar} target={target} />}
    />
  );
  // oxlint-enable react/refs
}

/**
 * The Star's place in its composer bar (a thread's is its details' Thread
 * shelf, `src/details/ThreadDetails.tsx`), each named in upstream's tooltip
 * (`BarTip`): Explorer, narrowed to the Star's folder, and while a
 * conversation runs its environment, which a sleeping Star's draft picks
 * with upstream's own environment picker instead.
 */
function StarBarEntries({ bar, target }: { bar: HTMLElement; target: StarTarget }) {
  const state = useSyncExternalStore(subscribeToThreads, threadsSnapshot);
  const held = state.environments.find((candidate) => candidate.id === target.environmentId);
  const environment =
    target.kind === "draft" || held === undefined
      ? null
      : `Environment: ${held.label}${held.name === held.label ? "" : ` (${held.name})`}`;
  const run = (command: string) =>
    void getService(ICommandService).then((commands) => commands.executeCommand(command));
  return (
    <>
      {createPortal(
        <div data-chat-composer-slot-item="shell" className="pult-bar-entries">
          <BarTip label="Explorer">
            <button
              type="button"
              className="pult-bar-entry pult-bar-button"
              aria-label="Explorer"
              onClick={() => run("pult-shell.openThreadExplorer")}
            >
              <i className="codicon codicon-files" aria-hidden />
            </button>
          </BarTip>
        </div>,
        bar,
      )}
      {environment === null
        ? null
        : createPortal(
            <div data-chat-composer-slot-item="environment" className="pult-bar-entries">
              <BarTip label={environment}>
                <button
                  type="button"
                  className="pult-bar-entry pult-bar-button"
                  aria-label={environment}
                >
                  <i className="codicon codicon-vm" aria-hidden />
                </button>
              </BarTip>
            </div>,
            bar,
          )}
    </>
  );
}
