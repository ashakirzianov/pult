import { getService, ICommandService } from "@codingame/monaco-vscode-api";
import { type IAction, toAction } from "@codingame/monaco-vscode-api/vscode/vs/base/common/actions";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { extensionRows } from "../extensions/index.ts";
import { type PageRow, rowRef, shownRows } from "../extensions/ui.ts";
import { ExtensionRow } from "./ExtensionRow.tsx";
import { shownPosted } from "./poster.ts";
import { secretStore } from "../secrets/model.ts";
import type { PageSecret } from "../secrets/secrets.ts";

import { starStore } from "../stars/model.ts";
import { starEnabled } from "../stars/settings.ts";
import type { Star } from "../stars/stars.ts";
import { retrySettledThreads, showSettledThreads } from "../threads/model.ts";
import {
  settleThread,
  showSnoozeMenu,
  showThreadMenu,
  unsettleThread,
  wakeThread,
} from "../threads/park.ts";
import { parkActions } from "../threads/parking.ts";
import { limitedLabel, NO_THREAD_FEATURES, promptCacheWarning } from "../threads/presentation.ts";
import { projectIconUri, threadProjectIcon, useProjectIcons } from "../threads/projectIcon.ts";
import { onDidSelectThread, selectedDraft } from "../threads/selection.ts";
import {
  isSubagent,
  scopedKey,
  type ShellThread,
  type ThreadFeatures,
  type ThreadState,
  threadStore,
} from "../threads/store.ts";
import { DraftCard, EnvironmentChip } from "./DraftCard.tsx";
import {
  hasNoDraftCard,
  type ProjectDraft,
  projectDrafts,
  snoozedDrafts,
  threadsWithUnsentMessages,
} from "./drafts.ts";
import { ExplorerShelf } from "./ExplorerShelf.tsx";
import { selectionSnapshot, showingSettled } from "./jump.ts";
import { JumpHint } from "./JumpHint.tsx";
import { LimitsShelf } from "./LimitsShelf.tsx";
import { SourceControlShelf } from "./SourceControlShelf.tsx";
import {
  extensionRowKey,
  draftCards as draftCardsOf,
  draftKey,
  inboxRows,
  keyOf,
  openShelves,
  type PanelShelf,
  SETTLED_TAIL_INITIAL_COUNT,
  SETTLED_TAIL_PAGE_COUNT,
  secretKey,
  settledRows,
  starKey,
} from "./order.ts";
import {
  SHELF_ICONS,
  shelfDrag,
  ShelfDropLine,
  shelfDropHandlers,
  ShelfHeader,
  shelfOrder,
  useReveal,
} from "./shelves.tsx";
import { SecretCard } from "./SecretCard.tsx";
import { StarCard } from "./StarCard.tsx";
import { setSleepingStarsShown, sleepingStarsShown, starsOnShelf } from "./starShelf.ts";

/** A row's object, which the rows it was listed from hold by its key. */
function found<Row>(rows: ReadonlyMap<string, Row>, key: string): Row {
  const row = rows.get(key);
  if (row === undefined) throw new Error(`Inbox lists a row it does not hold: ${key}`);
  return row;
}

function unreachable(value: never): never {
  throw new Error(`unreachable: ${JSON.stringify(value)}`);
}

function run(command: string, ...args: unknown[]): void {
  void getService(ICommandService).then((commands) => commands.executeCommand(command, ...args));
}

/** The thread store for `useSyncExternalStore`, at module level so a render does not re-subscribe. */
const subscribeToThreads = (listener: () => void) => threadStore.subscribe(listener);
const threadsSnapshot = () => threadStore.get();

/** What a thread is doing, as its status reads: Working, Waiting on background work, or neither. */
export type Activity = "working" | "waiting" | null;

/**
 * Each thread's activity, by its key: Waiting when upstream parks it on
 * background work, or while it does nothing itself but a subagent below it
 * works; Working while it works. A side chat's work is its own: its parent
 * does not wait on it.
 */
export function threadActivities(threads: ReadonlyArray<ShellThread>): Map<string, Activity> {
  const byKey = new Map(threads.map((thread) => [keyOf(thread), thread]));
  const parentOf = (thread: ShellThread | undefined) =>
    thread?.parentId == null || thread.sideChat
      ? null
      : scopedKey(thread.environmentId, thread.parentId);
  const waitingOnSubagents = new Set<string>();
  for (const thread of threads) {
    if (!thread.working) continue;
    // Its ancestors up the lineage; one already marked has its own marked too.
    for (
      let key = parentOf(thread);
      key !== null && !waitingOnSubagents.has(key);
      key = parentOf(byKey.get(key))
    ) {
      waitingOnSubagents.add(key);
    }
  }
  return new Map(
    threads.map((thread): [string, Activity] => [
      keyOf(thread),
      thread.working
        ? thread.waiting
          ? "waiting"
          : "working"
        : waitingOnSubagents.has(keyOf(thread))
          ? "waiting"
          : null,
    ]),
  );
}

/** Each thread's subagents, nested ones too, by the key of the thread at the top of their lineage: active first, then newest first. */
export function subagentsByRoot(
  threads: ReadonlyArray<ShellThread>,
  activities: Map<string, Activity>,
): Map<string, ShellThread[]> {
  const byRoot = new Map<string, ShellThread[]>();
  for (const thread of threads) {
    if (!isSubagent(thread)) continue;
    const root = scopedKey(thread.environmentId, thread.rootId);
    const list = byRoot.get(root) ?? [];
    list.push(thread);
    byRoot.set(root, list);
  }
  for (const list of byRoot.values()) {
    const active = (thread: ShellThread) => Number(activities.get(keyOf(thread)) != null);
    list.sort((a, b) => active(b) - active(a) || Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }
  return byRoot;
}

/**
 * The Pult tab's view, under the sidebar's title row: its shelves in the
 * remembered top and bottom groups (`shelfOrder`, `shelves.tsx`), each left out while
 * it holds nothing and, closed, its icon in the tray (`TrayShelves.tsx`),
 * one bordered element of shelves stacked from the top, a divider between
 * them, the panel's notice, Not connected or No threads, after them. The Stars' shelf holds the
 * Stars' squares, wrapping, while Show Star is on (`StarCard.tsx`, `src/stars/`); a
 * Star's threads have no card of their own. The Explorer shelf is the
 * Explorer workspace (`ExplorerShelf.tsx`). Every held environment's threads
 * are cards, in the store's order, which is upstream's: pinned and active
 * under Inbox, whose first cards are the projects' drafts of new threads
 * that hold something (`drafts.ts`), newest first, and the selected draft,
 * then the secrets threads' agents wait for (`SecretCard.tsx`) and the
 * extensions' rows (`ExtensionRow.tsx`), a Star's while Show Star is on, the rows
 * Inbox's order lists (`inboxRows`), a channel's among them while it is unread;
 * then the Channels shelf, every channel's row (`plugins/pult`, `src/channels/`); then the Working and Snoozed shelves, each led by its extensions' rows, and Settled, its extensions' rows and threads in one order, newest first (`settledRows`). While the page holds
 * several environments, each card names its own. No card expands: a
 * thread's details and its subagents are the right panel's shelves
 * (`src/details/`); a subagent has no card, so while one is selected its
 * root's card is the selected one. The Limits shelf is the
 * providers' usage (`LimitsShelf.tsx`), its rows no jump targets. Cmd+1 to
 * Cmd+9 jump to the rows in the panel's order (`order.ts`, `jump.ts`). A
 * shelf's header dragged moves it within or between groups, or into the
 * tray to close it, and a tray icon dragged here opens its shelf
 * where it drops within its group.
 */
export function PanelView() {
  const state = useSyncExternalStore(subscribeToThreads, threadsSnapshot);
  const selection = useSyncExternalStore(onDidSelectThread, selectionSnapshot);
  const now = useMinuteClock();
  // Read on the selection's change, which re-renders the panel.
  const draft = selectedDraft();
  const drafts = useSyncExternalStore(projectDrafts.subscribe, projectDrafts.get);
  const snoozedDraftCards = useSyncExternalStore(snoozedDrafts.subscribe, snoozedDrafts.get);
  const working = state.threads.filter((thread) => thread.shelf === "working");
  const snoozed = state.threads.filter((thread) => thread.shelf === "snoozed");
  const settled = state.threads.filter((thread) => thread.shelf === "settled");
  const activities = threadActivities(state.threads);
  const environments = new Map(
    state.environments.map((environment) => [environment.id, environment]),
  );
  /** The environment's name on its cards, while there are several to tell apart. */
  const chip = (environmentId: string) =>
    state.environments.length > 1 ? environments.get(environmentId)?.name : undefined;
  // The selected card: the selected thread's own, or for a subagent its root's.
  const selectedThread = state.threads.find((thread) => keyOf(thread) === selection);
  const selectedCard =
    selectedThread !== undefined && isSubagent(selectedThread)
      ? scopedKey(selectedThread.environmentId, selectedThread.rootId)
      : selection;
  // The drafts with something in them, and the selected one even while it is empty, first.
  const isSelectedDraft = (candidate: ProjectDraft) => draftKey(candidate) === selection;
  const draftCards = draftCardsOf(drafts, draft, new Set(environments.keys()), hasNoDraftCard);
  const draftCard = (candidate: ProjectDraft) => (
    <DraftCard
      key={draftKey(candidate)}
      environmentId={candidate.environmentId}
      projectId={candidate.projectId}
      {...(candidate.draft === undefined
        ? {}
        : { draft: candidate.draft, snoozedUntil: candidate.snoozedUntil ?? null })}
      environment={chip(candidate.environmentId)}
      preview={candidate.preview}
      selected={isSelectedDraft(candidate)}
    />
  );
  const stars = useSyncExternalStore(starStore.subscribe, starStore.get);
  const starsShown = useSyncExternalStore(starEnabled.subscribe, starEnabled.get);
  const showSleeping = useSyncExternalStore(sleepingStarsShown.subscribe, sleepingStarsShown.get);
  // A Star's square stands for its conversation: selected with the Star, or with one of its conversation's subagents.
  const starCard = (star: Star) => {
    const conversation = star.current === null ? undefined : keyOf(star.current);
    return (
      <StarCard
        key={starKey(star.id)}
        star={star}
        selected={
          selection === starKey(star.id) ||
          (conversation !== undefined && selectedCard === conversation)
        }
      />
    );
  };
  const card = (thread: ShellThread) => (
    <ThreadCard
      key={keyOf(thread)}
      thread={thread}
      environment={chip(thread.environmentId)}
      activities={activities}
      features={environments.get(thread.environmentId)?.features ?? NO_THREAD_FEATURES}
      selected={keyOf(thread) === selectedCard}
      now={now}
    />
  );
  // Extensions' rows (the asks'), each on its shelf before its threads; a `star-mark` poster's none while Show Star is off.
  const extensions = shownRows(
    useSyncExternalStore(extensionRows.subscribe, extensionRows.get),
    starsShown,
  );
  const extensionKeyOf = (page: PageRow) => extensionRowKey({ ...page, key: page.row.key });
  const extensionRow = (page: PageRow) => (
    <ExtensionRow
      key={extensionKeyOf(page)}
      page={page}
      environment={chip(page.environmentId)}
      now={now}
    />
  );
  const extensionsOn = (shelf: PageRow["row"]["shelf"]) =>
    extensions.filter((page) => page.row.shelf === shelf);
  const secrets = shownPosted(
    useSyncExternalStore(secretStore.subscribe, secretStore.get),
    starsShown,
  );
  const secretCard = (secret: PageSecret) => (
    <SecretCard
      key={secretKey(secret)}
      secret={secret}
      environment={chip(secret.environmentId)}
      now={now}
    />
  );
  // Inbox's rows in its order, each drawn as its kind's card.
  const byKey = <Row,>(rows: ReadonlyArray<Row>, key: (row: Row) => string) =>
    new Map(rows.map((row) => [key(row), row] as const));
  const secretsByKey = byKey(secrets, secretKey);
  const extensionsByKey = byKey(extensions, extensionKeyOf);
  const inbox = inboxRows({
    drafts: draftCards,
    secrets,
    extensions: extensions.map(rowRef),
    threads: state.threads,
    environmentIds: [...environments.keys()],
  }).map((row) => {
    switch (row.kind) {
      case "draft":
        return draftCard(row.draft);
      case "secret":
        return secretCard(found(secretsByKey, row.key));
      case "extension":
        return extensionRow(found(extensionsByKey, row.key));
      case "thread":
        return card(row.thread);
      case "star":
      case "file":
        throw new Error(`Inbox has no ${row.kind} row`);
      default:
        return unreachable(row);
    }
  });
  const order = useSyncExternalStore(shelfOrder.subscribe, shelfOrder.get);
  const dragging = useSyncExternalStore(shelfDrag.subscribe, shelfDrag.get) !== null;
  // The Stars' shelf is no shelf at all while Show Star is off.
  const shown = (group: "top" | "bottom") =>
    openShelves(order, group).filter((shelf) => shelf !== "stars" || starsShown);
  const shelf = (name: PanelShelf): React.ReactNode => {
    switch (name) {
      case "stars":
        return (
          <Shelf
            key={name}
            name={name}
            empty={stars.length === 0}
            actions={[newAction("New Star", "pult-shell.createStar")]}
            viewOptions={[
              toAction({
                id: "pult-shell.showSleepingStars",
                label: "Show sleeping",
                checked: showSleeping,
                run: () => setSleepingStarsShown(!showSleeping),
              }),
            ]}
          >
            {starsOnShelf(stars).map(starCard)}
          </Shelf>
        );
      case "explorer":
        return <ExplorerShelf key={name} environments={state.environments} />;
      case "sourceControl":
        return <SourceControlShelf key={name} />;
      case "inbox":
        return (
          <Shelf
            key={name}
            name={name}
            empty={inbox.length === 0}
            actions={[newAction("New Thread", "pult-shell.newThread")]}
          >
            {inbox}
          </Shelf>
        );
      case "channels":
        // Every channel, an unread one in Inbox too.
        return (
          <Shelf key={name} name={name} empty={extensionsOn("channels").length === 0}>
            {extensionsOn("channels").map(extensionRow)}
          </Shelf>
        );
      case "working":
      case "snoozed": {
        const threads = name === "working" ? working : snoozed;
        // Snoozed leads with the servers' snoozed drafts.
        const shelfDrafts = name === "snoozed" ? snoozedDraftCards : [];
        const count = threads.length + extensionsOn(name).length + shelfDrafts.length;
        return (
          <Shelf key={name} name={name} empty={count === 0}>
            {extensionsOn(name).map(extensionRow)}
            {shelfDrafts.map(draftCard)}
            {threads.map(card)}
          </Shelf>
        );
      }
      case "settled": {
        // Its threads and its extensions' rows in one order, newest first, as many as the tail shows.
        const settledOf = (count: number) =>
          settledRows({
            extensions: extensions.map(rowRef),
            threads: state.threads,
            environmentIds: [...environments.keys()],
            selection: selectedCard,
            settledCount: count,
            settledFrontier: state.settled.frontier,
          }).map((row) => {
            switch (row.kind) {
              case "extension":
                return extensionRow(found(extensionsByKey, row.key));
              case "thread":
                return card(row.thread);
              case "star":
              case "file":
              case "draft":
              case "secret":
                throw new Error(`Settled has no ${row.kind} row`);
            }
          });
        return (
          <Shelf
            key={name}
            name={name}
            empty={
              settled.length === 0 &&
              state.settled.count === 0 &&
              extensionsOn("settled").length === 0
            }
          >
            <SettledTail
              rows={settledOf}
              total={extensionsOn("settled").length + Math.max(settled.length, state.settled.count)}
              shelf={state.settled}
            />
          </Shelf>
        );
      }
      case "limits":
        return <LimitsShelf key={name} now={now} />;
    }
  };
  // What the panel says while it has no thread to show, under the shelves at its top.
  const notice =
    state.environments.length === 0 ? (
      <li key="notice" className="pult-panel-empty">
        <p>Not connected.</p>
        <button
          type="button"
          className="pult-panel-button"
          onClick={() => run("pult-shell.connect")}
        >
          Connect to Environment
        </button>
      </li>
    ) : state.threads.length === 0 && draftCards.length === 0 ? (
      <li key="notice" className="pult-panel-empty">
        No threads in {state.environments.map((environment) => environment.label).join(", ")}.
      </li>
    ) : null;
  return (
    <div className="pult-panel">
      <ul
        className={`pult-panel-cards${dragging ? " pult-shelf-dragging" : ""}`}
        {...shelfDropHandlers("open")}
      >
        {[
          ...shown("top").map(shelf),
          notice,
          <li key="gap" className="pult-shelf-gap" aria-hidden />,
          ...shown("bottom").map(shelf),
        ]}
        <ShelfDropLine place="open" />
      </ul>
    </div>
  );
}

/**
 * Stars, Inbox, Channels, Working, Snoozed or Settled under its header, Inbox's draft cards first among its
 * cards (`children`) always all shown; closed, it leaves the panel, its icon
 * in the tray (`TrayShelves.tsx`), which is highlighted while the shelf
 * holds the selected card. Where it is persists in localStorage
 * (`shelves.tsx`). `actions` and `viewOptions` are its header's menu's.
 */
function Shelf({
  name,
  empty,
  actions,
  viewOptions,
  children,
}: {
  name: "stars" | "inbox" | "channels" | "working" | "snoozed" | "settled";
  empty: boolean;
  actions?: ReadonlyArray<IAction>;
  viewOptions?: ReadonlyArray<IAction>;
  children: React.ReactNode;
}) {
  const element = useRef<HTMLLIElement>(null);
  // Mounted while empty too, so a reveal asked of an empty shelf is answered now, not when a card lands.
  useReveal(name, element);
  if (empty) return null;
  return (
    <li ref={element} className={`pult-shelf pult-shelf-${name}`} data-shelf={name}>
      <ShelfHeader
        shelf={name}
        label={SHELF_ICONS[name].label}
        actions={actions}
        viewOptions={viewOptions}
      />
      <ul className="pult-shelf-cards">{children}</ul>
    </li>
  );
}

/** A shelf menu's action running `command`: the Stars' New Star, the Inbox's New Thread. */
function newAction(label: string, command: string): IAction {
  return toAction({ id: command, label, run: () => run(command) });
}

/**
 * The settled shelf's tail: its first few rows (`settledRows`), a page more
 * per "Show more", and the selected thread even when it lies beyond, of the
 * `total` rows it holds. The shelf holds
 * more than the model lists while the shells leave older settled threads
 * out: the tail tells the model how many it shows, while it is mounted, and
 * the model reads them (`showSettledThreads`), the button reading Loading…
 * meanwhile, or Retry after a failed read.
 */
function SettledTail({
  rows,
  total,
  shelf,
}: {
  rows: (count: number) => ReadonlyArray<React.ReactNode>;
  total: number;
  shelf: ThreadState["settled"];
}) {
  const [count, setCount] = useState(SETTLED_TAIL_INITIAL_COUNT);
  useEffect(() => {
    showSettledThreads(count);
    showingSettled(count);
    return () => {
      showSettledThreads(0);
      showingSettled(SETTLED_TAIL_INITIAL_COUNT);
    };
  }, [count]);
  const visible = rows(count);
  const hidden = total - visible.length;
  return (
    <>
      {visible}
      {hidden > 0 ? (
        <li className="pult-shelf-more">
          <button
            type="button"
            className="pult-panel-button"
            disabled={shelf.loading}
            onClick={() =>
              shelf.failed ? retrySettledThreads() : setCount(count + SETTLED_TAIL_PAGE_COUNT)
            }
          >
            {shelf.loading
              ? "Loading…"
              : shelf.failed
                ? "Retry"
                : `Show ${Math.min(hidden, SETTLED_TAIL_PAGE_COUNT)} more`}
          </button>
        </li>
      ) : null}
    </>
  );
}

/**
 * T3 Code's thread card without its bottom row: project icon and name, its
 * `environment`'s label beside them while there are several (`EnvironmentChip`),
 * pin, a dot while it is not selected and its composer holds an unsent message, and status, then the title, as the button that selects the thread; on
 * hover or keyboard focus the status gives way to the thread's actions
 * (`StatusSlot`), and a right-click opens its menu (`showThreadMenu`).
 * It never expands: the thread's place, its changes and its subagents are
 * its details' shelves (`src/details/ThreadDetails.tsx`).
 */
function ThreadCard({
  thread,
  environment,
  activities,
  features,
  selected,
  now,
}: {
  thread: ShellThread;
  environment: string | undefined;
  activities: Map<string, Activity>;
  features: ThreadFeatures;
  selected: boolean;
  now: number;
}) {
  const select = () => run("pult-shell.selectThread", thread.environmentId, thread.id);
  // The selected thread's composer shows its message itself.
  const unsent =
    useSyncExternalStore(threadsWithUnsentMessages.subscribe, threadsWithUnsentMessages.get).has(
      keyOf(thread),
    ) && !selected;
  useProjectIcons();
  const activity = activities.get(keyOf(thread)) ?? null;
  return (
    <li
      className={`pult-card${selected ? " pult-card-selected" : ""}${thread.shelf === "settled" ? " pult-card-settled" : ""}`}
    >
      {/* A button by role, as upstream's card: its actions are buttons inside it. */}
      <div
        role="button"
        tabIndex={0}
        className="pult-card-select"
        // On the card, since hovering it swaps the status for the thread's actions.
        title={ageWarning(thread, activity, now) ?? undefined}
        aria-current={selected || undefined}
        onClick={select}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " "))
            return;
          event.preventDefault();
          select();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          void showThreadMenu(thread, { x: event.clientX, y: event.clientY });
        }}
      >
        <span className="pult-card-top">
          <img
            className="pult-card-icon"
            src={projectIconUri(threadProjectIcon(thread)).toString(true)}
            alt=""
          />
          <span className="pult-card-project">{thread.projectName}</span>
          <EnvironmentChip label={environment} />
          {thread.pinned ? (
            <i
              className="codicon codicon-pinned pult-card-pin"
              title="Pinned"
              aria-label="Pinned"
            />
          ) : null}
          {unsent ? (
            <span className="pult-card-unsent" title="Unsent message" aria-label="Unsent message" />
          ) : null}
          <StatusSlot thread={thread} features={features}>
            <Status thread={thread} activity={activity} now={now} />
          </StatusSlot>
        </span>
        <span className="pult-card-title">{thread.title}</span>
        <JumpHint rowKey={keyOf(thread)} />
      </div>
    </li>
  );
}

/**
 * The card's top-right slot: its status, giving way on hover or keyboard
 * focus to the thread's actions, as upstream's card: on a pinned or active
 * card the snooze clock (while the thread can be snoozed now) and Settle, on
 * a snoozed one Wake, on a settled one Un-settle, each while the server has
 * the feature. The actions stay shown while the clock's menu is open, and a
 * click on one does not select the card.
 */
function StatusSlot({
  thread,
  features,
  children,
}: {
  thread: ShellThread;
  features: ThreadFeatures;
  children: React.ReactNode;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const offered = parkActions(thread, features);
  const onCard =
    thread.shelf === "pinned" || thread.shelf === "active" || thread.shelf === "working";
  const actions = [
    onCard && offered.snooze && thread.canSnooze ? (
      <button
        key="snooze"
        type="button"
        title="Snooze"
        aria-label="Snooze thread"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={(event) => {
          setMenuOpen(true);
          void showSnoozeMenu(thread, event.currentTarget, () => setMenuOpen(false));
        }}
      >
        <i className="codicon codicon-clock" aria-hidden />
      </button>
    ) : null,
    onCard && offered.settle ? (
      <button
        key="settle"
        type="button"
        title="Settle thread"
        onClick={() => void settleThread(thread)}
      >
        <i className="codicon codicon-check" aria-hidden />
        Settle
      </button>
    ) : null,
    offered.wake ? (
      <button
        key="wake"
        type="button"
        title="Wake thread"
        aria-label="Wake thread"
        onClick={() => wakeThread(thread)}
      >
        <i className="codicon codicon-bell" aria-hidden />
      </button>
    ) : null,
    offered.unsettle ? (
      <button
        key="unsettle"
        type="button"
        title="Un-settle thread"
        aria-label="Un-settle thread"
        onClick={() => unsettleThread(thread)}
      >
        <i className="codicon codicon-discard" aria-hidden />
      </button>
    ) : null,
  ].filter((action) => action !== null);
  if (actions.length === 0) return <>{children}</>;
  return (
    <span className={`pult-card-slot${menuOpen ? " pult-card-slot-open" : ""}`}>
      {children}
      {/* Clicks stop here, short of the card that selects the thread. */}
      <span className="pult-card-actions" onClick={(event) => event.stopPropagation()}>
        {actions}
      </span>
    </span>
  );
}

/** The warning a status showing the thread's plain age gives while its prompt cache is about to expire. */
function ageWarning(thread: ShellThread, activity: Activity, now: number): string | null {
  if (
    activity !== null ||
    thread.usageLimit !== null ||
    thread.latestRun?.status === "failed" ||
    thread.woke ||
    thread.shelf === "snoozed" ||
    thread.shelf === "settled"
  )
    return null;
  return promptCacheWarning(thread, now);
}

/** A card's or a subagent's status: the run state when it says something, a usage limit's stop ahead of a failure, then Woke, else the thread's age, in the warning colour while its prompt cache is about to expire. */
export function Status({
  thread,
  activity,
  now,
}: {
  thread: ShellThread;
  activity: Activity;
  now: number;
}) {
  if (activity === "working") {
    return (
      <span className="pult-card-status pult-card-status-working">
        Working{thread.workingSince === null ? null : <Elapsed since={thread.workingSince} />}
      </span>
    );
  }
  if (activity === "waiting")
    return <span className="pult-card-status pult-card-status-waiting">Waiting</span>;
  if (thread.usageLimit !== null) {
    return (
      <span className="pult-card-status pult-card-status-limited">
        {limitedLabel(thread.usageLimit, now, new Intl.DateTimeFormat().resolvedOptions().timeZone)}
      </span>
    );
  }
  if (thread.latestRun?.status === "failed")
    return <span className="pult-card-status pult-card-status-failed">Failed</span>;
  if (thread.woke) {
    return (
      <span className="pult-card-status pult-card-status-woke">
        <i className="codicon codicon-bell-dot" aria-hidden /> Woke
      </span>
    );
  }
  if (thread.shelf === "snoozed") {
    return (
      <span className="pult-card-status">
        <i className="codicon codicon-bell-slash" aria-hidden /> Snoozed
      </span>
    );
  }
  if (thread.shelf === "settled") {
    return (
      <span className="pult-card-status">
        <i className="codicon codicon-check" aria-hidden />{" "}
        {age(thread.ageFrom ?? thread.updatedAt, now)}
      </span>
    );
  }
  const warning = ageWarning(thread, activity, now);
  return (
    <span
      className={`pult-card-status${warning === null ? "" : " pult-card-status-cache"}`}
      title={warning ?? undefined}
    >
      {age(thread.ageFrom ?? thread.updatedAt, now)}
    </span>
  );
}

/** The time since `iso`, in T3 Code's short form: `now`, `5m`, `3h`, `2d`. */
export function age(iso: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (Number.isNaN(minutes)) return "";
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * The time since `since`, ticking each second, in upstream's subagent form:
 * `45s`, `3m 05s`, `1h 02m`. Its own clock, so a tick re-renders only it.
 */
export function Elapsed({ since }: { since: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - Date.parse(since)) / 1_000));
  if (Number.isNaN(seconds)) return null;
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const text =
    minutes === 0
      ? `${seconds}s`
      : hours === 0
        ? `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`
        : `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
  return <span className="pult-card-elapsed">{text}</span>;
}

/** The current time, updated once a minute, so the ages do not go stale. */
export function useMinuteClock(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
