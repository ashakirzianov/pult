import type { IAction } from "@codingame/monaco-vscode-api/vscode/vs/base/common/actions";
import { useRef, useSyncExternalStore } from "react";

import { createShelves, readShelfOrder, ShelfHeaderFrame } from "../panel/shelves.tsx";

const SHELVES_KEY = "pult-shell.details.shelf-order";

/**
 * The right panel's shelves, a Star's and a thread's in one default order;
 * Asks and Schedules are one shelf each for both (`pult/decisions`,
 * `view-right-panel`).
 */
const DETAILS_SHELVES = [
  "asks",
  "channels",
  "channel",
  "thread",
  "changes",
  "actions",
  "servers",
  "subagents",
  "sideChats",
  "schedules",
  "settings",
] as const;

export type DetailsShelfName = (typeof DETAILS_SHELVES)[number];

/** The shelves a Star's details show. */
export const STAR_SHELVES: ReadonlyArray<DetailsShelfName> = [
  "asks",
  "channels",
  "channel",
  "schedules",
  "settings",
];

/** The shelves a thread's or a draft's details show. */
export const THREAD_SHELVES: ReadonlyArray<DetailsShelfName> = [
  "asks",
  "thread",
  "changes",
  "actions",
  "servers",
  "subagents",
  "sideChats",
  "schedules",
];

/** Each shelf's label and codicon, its header's and its tray icon's (`DetailsTray.tsx`). */
export const DETAILS_SHELF_ICONS: Record<
  DetailsShelfName,
  { readonly label: string; readonly icon: string }
> = {
  asks: { label: "Asks", icon: "comment-unresolved" },
  channels: { label: "Channels", icon: "comment-discussion" },
  channel: { label: "Channel", icon: "info" },
  thread: { label: "Thread", icon: "info" },
  changes: { label: "Changes", icon: "source-control" },
  actions: { label: "Actions", icon: "play" },
  servers: { label: "Servers", icon: "server-process" },
  subagents: { label: "Subagents", icon: "hubot" },
  sideChats: { label: "Side chats", icon: "comment-discussion" },
  schedules: { label: "Schedules", icon: "calendar" },
  settings: { label: "Star Settings", icon: "settings" },
};

/** The right panel's shelves, one order for every subject, as the left panel's (`createShelves`). */
export const detailsShelves = createShelves(
  SHELVES_KEY,
  readShelfOrder(SHELVES_KEY, DETAILS_SHELVES, {
    top: DETAILS_SHELVES,
    bottom: [],
    closed: [],
    maximized: null,
  }),
);

/** An open shelf of the right panel: its header, with `status` after its label and `actions` and then
 * `viewOptions` in its menu, over its rows. */
export function DetailsShelf({
  name,
  status = null,
  className = "",
  actions,
  viewOptions,
  children,
}: {
  name: DetailsShelfName;
  status?: React.ReactNode;
  className?: string;
  actions?: ReadonlyArray<IAction>;
  viewOptions?: ReadonlyArray<IAction>;
  children: React.ReactNode;
}) {
  const element = useRef<HTMLLIElement>(null);
  detailsShelves.useReveal(name, element);
  const maximized =
    useSyncExternalStore(detailsShelves.shelfOrder.subscribe, detailsShelves.shelfOrder.get)
      .maximized === name;
  const { label, icon } = DETAILS_SHELF_ICONS[name];
  return (
    <li ref={element} className={`pult-shelf pult-details-shelf ${className}`} data-shelf={name}>
      <ShelfHeaderFrame
        label={label}
        icon={icon}
        status={status}
        actions={actions}
        viewOptions={viewOptions}
        drag={detailsShelves.shelfDragHandlers(name)}
        stickAction={() => detailsShelves.stickAction(name)}
        onClose={() => detailsShelves.closeShelf(name)}
        maximized={maximized}
        onMaximize={() => detailsShelves.maximizeShelf(maximized ? null : name)}
      />
      {children}
    </li>
  );
}
