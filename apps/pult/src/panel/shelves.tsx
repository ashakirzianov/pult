import { getService } from "@codingame/monaco-vscode-api";
import {
  type IAction,
  Separator,
  toAction,
} from "@codingame/monaco-vscode-api/vscode/vs/base/common/actions";
import { IContextMenuService } from "@codingame/monaco-vscode-api/vscode/vs/platform/contextview/browser/contextView.service";
import { type ComponentProps, type RefObject, useEffect, useSyncExternalStore } from "react";

import { flatStill } from "../stars/flat/star.ts";
import markCss from "../stars/flat/star.css?raw";

import {
  addSourceControl,
  closedShelves,
  closeIn,
  DEFAULT_SHELF_ORDER,
  dockStatusShelves,
  groupOf,
  maximizeIn,
  moveIn,
  openIn,
  openShelves,
  PANEL_SHELVES,
  type PanelShelf,
  parseShelfOrder,
  type ShelfGroup,
  type ShelfOrder,
} from "./order.ts";

/** The Stars' icon, the Star's mark (`ShelfIcon`) where every other shelf's is a codicon. */
const STAR_MARK = "pult-shelf-star-mark";

/** The Star's mark awake, still, as a mask, so `ShelfIcon` draws it in its element's colour as a codicon is. */
const starMarkMask = `url("data:image/svg+xml,${encodeURIComponent(
  flatStill("awake", 0, `${markCss}\n.flat-star { color: #000; --err: #000; }`),
)}")`;

/** Each shelf's label and icon, a codicon or `STAR_MARK`, its header's and its tray icon's (`TrayShelves.tsx`). */
export const SHELF_ICONS: Record<PanelShelf, { readonly label: string; readonly icon: string }> = {
  stars: { label: "Stars", icon: STAR_MARK },
  explorer: { label: "Files", icon: "files" },
  sourceControl: { label: "Source Control", icon: "source-control" },
  inbox: { label: "Inbox", icon: "inbox" },
  channels: { label: "Channels", icon: "comment-discussion" },
  working: { label: "Working", icon: "pulse" },
  snoozed: { label: "Snoozed", icon: "bell-slash" },
  settled: { label: "Settled", icon: "check" },
  limits: { label: "Limits", icon: "dashboard" },
};

/** A shelf's icon, `SHELF_ICONS`' or its header's own: the codicon it names, or the Star's mark. */
export function ShelfIcon({ icon, className = "" }: { icon: string; className?: string }) {
  return icon === STAR_MARK ? (
    <i
      className={`pult-shelf-star-mark ${className}`}
      style={{ maskImage: starMarkMask }}
      aria-hidden
    />
  ) : (
    <i className={`codicon codicon-${icon} ${className}`} aria-hidden />
  );
}

/** Where the shelves' order is kept, as upstream keeps its shelves' state. */
const OLD_ORDER_KEY = "pult-shell.panel.shelves";
const V2_ORDER_KEY = "pult-shell.panel.shelves.v2";
const V3_ORDER_KEY = "pult-shell.panel.shelves.v3";
const V4_ORDER_KEY = "pult-shell.panel.shelves.v4";
const ORDER_KEY = "pult-shell.panel.shelves.v5";
/** Where each shelf kept whether it was closed before the order, read once as the first closed list. */
const legacyClosedKey = (shelf: PanelShelf) => `pult-shell.panel.${shelf}-closed`;

/** The order stored under `key`, or `fallback` where none is, or what is there is no order of `names`. */
export function readShelfOrder<Name extends string>(
  key: string,
  names: ReadonlyArray<Name>,
  fallback: ShelfOrder<Name>,
): ShelfOrder<Name> {
  const stored = localStorage.getItem(key);
  if (stored === null) return fallback;
  const order = parseShelfOrder(parseJson(stored), names);
  if (order !== null) return order;
  console.error(`Pult: ${key} holds no shelf order; the panel starts from its default.`);
  return fallback;
}

function loadOrder(): ShelfOrder {
  if (localStorage.getItem(ORDER_KEY) !== null)
    return readShelfOrder(ORDER_KEY, PANEL_SHELVES, DEFAULT_SHELF_ORDER);
  // v5 adds Source Control, closed, which an older order would take open.
  const migrated = addSourceControl(loadV4Order());
  localStorage.setItem(ORDER_KEY, JSON.stringify(migrated));
  return migrated;
}

function loadV4Order(): ShelfOrder {
  if (localStorage.getItem(V4_ORDER_KEY) !== null)
    return readShelfOrder(V4_ORDER_KEY, PANEL_SHELVES, DEFAULT_SHELF_ORDER);
  // v4 adds the maximized shelf, none in an order of v3 (`parseShelfOrder`).
  return loadV3Order();
}

function loadV3Order(): ShelfOrder {
  if (localStorage.getItem(V3_ORDER_KEY) !== null)
    return readShelfOrder(V3_ORDER_KEY, PANEL_SHELVES, DEFAULT_SHELF_ORDER);
  return dockStatusShelves(loadV2Order());
}

/** The order as v2 kept it, or as v2 migrated it from what came before; v3 docks its status shelves once. */
function loadV2Order(): ShelfOrder {
  if (localStorage.getItem(V2_ORDER_KEY) !== null)
    return readShelfOrder(V2_ORDER_KEY, PANEL_SHELVES, DEFAULT_SHELF_ORDER);
  if (localStorage.getItem(OLD_ORDER_KEY) !== null) {
    const order = readShelfOrder(OLD_ORDER_KEY, PANEL_SHELVES, DEFAULT_SHELF_ORDER);
    const orderedOpen = openShelves(order, "top");
    const open = PANEL_SHELVES.filter((name) => orderedOpen.includes(name));
    const previous = [...PANEL_SHELVES.slice(0, -2), "settled", "limits"].filter((name) =>
      orderedOpen.includes(name as PanelShelf),
    );
    return previous.every((name, index) => orderedOpen[index] === name)
      ? { ...order, top: [...open, ...closedShelves(order)] }
      : order;
  }
  const order = PANEL_SHELVES.reduce(
    (each, shelf) =>
      localStorage.getItem(legacyClosedKey(shelf)) === "true" ? closeIn(each, shelf) : each,
    DEFAULT_SHELF_ORDER,
  );
  for (const shelf of PANEL_SHELVES) localStorage.removeItem(legacyClosedKey(shelf));
  return order;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Where a shelf can be dropped: its panel, or its panel's tray. */
export type ShelfPlace = "open" | "tray";

type DropTarget = { readonly place: ShelfPlace; readonly at: number };

interface ShelfDrag<Name extends string> {
  readonly shelf: Name;
  readonly target: DropTarget | null;
}

/** One panel's remembered placement, open state and drag. Each panel accepts only its own drags. */
export function createShelves<Name extends string>(key: string, initial: ShelfOrder<Name>) {
  let order = initial;
  /** The latest ask to bring an opened shelf into view, numbered so a shelf answers each once. */
  let reveal: { readonly shelf: Name; readonly serial: number } | null = null;
  let revealed = 0;
  let drag: ShelfDrag<Name> | null = null;
  const listeners = new Set<() => void>();

  function update(next: ShelfOrder<Name>): void {
    if (next !== order) {
      order = next;
      localStorage.setItem(key, JSON.stringify(order));
    }
    for (const listener of listeners) listener();
  }

  const shelfOrder = {
    get: () => order,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  function setDrag(next: ShelfDrag<Name> | null): void {
    const same =
      next === drag ||
      (next !== null &&
        drag !== null &&
        next.shelf === drag.shelf &&
        next.target?.place === drag.target?.place &&
        next.target?.at === drag.target?.at);
    if (same) return;
    drag = next;
    for (const listener of listeners) listener();
  }

  /** Project the pointer onto the shown shelves to find the new order and the drop line. */
  function aim(event: React.DragEvent<HTMLElement>, place: ShelfPlace, shelf: Name) {
    const vertical = place === "open";
    const container = event.currentTarget;
    const box = container.getBoundingClientRect();
    const reverse = !vertical && getComputedStyle(container).flexDirection === "row-reverse";
    const offset = (edge: number) =>
      vertical
        ? edge - box.top + container.scrollTop
        : reverse
          ? box.right - edge - container.scrollLeft
          : edge - box.left + container.scrollLeft;
    const pointer = offset(vertical ? event.clientY : event.clientX);
    const shown = [...container.querySelectorAll<HTMLElement>(":scope > [data-shelf]")].map(
      (element) => {
        const rect = element.getBoundingClientRect();
        const start = offset(vertical ? rect.top : reverse ? rect.right : rect.left);
        const end = offset(vertical ? rect.bottom : reverse ? rect.left : rect.right);
        return { name: element.dataset.shelf as Name, start, end };
      },
    );
    const gap = container.querySelector(":scope > .pult-shelf-gap")?.getBoundingClientRect();
    const inGap = gap !== undefined && event.clientY >= gap.top && event.clientY <= gap.bottom;
    const anchor = shown.find((each) => each.end >= pointer) ?? shown.at(-1);
    const group: ShelfGroup = inGap
      ? event.clientY < (gap.top + gap.bottom) / 2
        ? "top"
        : "bottom"
      : anchor === undefined
        ? groupOf(order, shelf)
        : groupOf(order, anchor.name);
    const fromTray = order.closed.includes(shelf);
    let next: ShelfOrder<Name>;
    if (!vertical && !fromTray) {
      next = closeIn(order, shelf);
    } else {
      const beforeBottom = inGap && group === "bottom";
      const relativeTo = inGap ? (beforeBottom ? order.bottom[0] : undefined) : anchor?.name;
      const after = !inGap && anchor !== undefined && pointer > (anchor.start + anchor.end) / 2;
      const moved = moveIn(order, shelf, group, relativeTo ?? null, after);
      next = vertical && fromTray ? openIn(moved, shelf) : moved;
    }
    if (next === order) return null;
    const placed = vertical ? openShelves(next, group) : closedShelves(next);
    const visible = placed.filter(
      (each) => each === shelf || shown.some((other) => other.name === each),
    );
    const index = visible.indexOf(shelf);
    const edge = (name: Name | undefined) => shown.find((each) => each.name === name);
    const at =
      edge(visible[index + 1])?.start ??
      edge(visible[index - 1])?.end ??
      (gap === undefined ? 0 : offset(group === "top" ? gap.top : gap.bottom));
    return { next, target: { place, at: reverse ? container.clientWidth - at : at } };
  }

  function stickAction(shelf: Name) {
    const group = groupOf(order, shelf) === "top" ? "bottom" : "top";
    return toAction({
      id: `pult-shell.stickShelf.${shelf}`,
      label: `Stick to ${group}`,
      run: () => update(moveIn(order, shelf, group)),
    });
  }

  const shelfDrag = { get: () => drag, subscribe: shelfOrder.subscribe };

  return {
    shelfOrder,
    shelfDrag,
    stickAction,
    /** Draws `shelf` alone over the panel's shelves, or with null the panel as it was. */
    maximizeShelf(shelf: Name | null): void {
      update(maximizeIn(order, shelf));
    },
    trayMenu(shelf: Name) {
      return (event: React.MouseEvent) => {
        event.preventDefault();
        void showShelfMenu({ x: event.clientX, y: event.clientY }, [stickAction(shelf)]);
      };
    },
    closeShelf(shelf: Name): void {
      update(closeIn(order, shelf));
    },
    /** Opens the shelf in its remembered place and brings it into view, minimizing another maximized. */
    openShelf(shelf: Name): void {
      reveal = { shelf, serial: (reveal?.serial ?? 0) + 1 };
      update(openIn(order, shelf));
    },
    /** A shelf header's or tray icon's `draggable` handlers: the drag of `shelf`, ended however it ends. */
    shelfDragHandlers(shelf: Name) {
      return {
        draggable: true,
        onDragStart(event: React.DragEvent) {
          event.dataTransfer.effectAllowed = "move";
          // Some data, without which Chromium starts no drag; the shelf itself is `drag`'s.
          event.dataTransfer.setData("application/x-pult-shelf", shelf);
          setDrag({ shelf, target: null });
        },
        onDragEnd: () => setDrag(null),
      };
    },
    /** Handle drops on the list or tray containing the direct children marked with `data-shelf`. */
    shelfDropHandlers(place: ShelfPlace, onDrop: (shelf: Name) => void = () => {}) {
      return {
        onDragOver(event: React.DragEvent<HTMLElement>) {
          if (drag === null) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setDrag({ shelf: drag.shelf, target: aim(event, place, drag.shelf)?.target ?? null });
        },
        onDragLeave(event: React.DragEvent<HTMLElement>) {
          if (drag === null || event.currentTarget.contains(event.relatedTarget as Node | null))
            return;
          setDrag({ shelf: drag.shelf, target: null });
        },
        onDrop(event: React.DragEvent<HTMLElement>) {
          if (drag === null) return;
          event.preventDefault();
          const { shelf } = drag;
          const drop = aim(event, place, shelf);
          setDrag(null);
          if (drop === null) return;
          const closing = !order.closed.includes(shelf) && drop.next.closed.includes(shelf);
          update(drop.next);
          if (closing) onDrop(shelf);
        },
      };
    },
    /** The line where a shelf dragged over `place` would drop, in that place's element. */
    ShelfDropLine({ place }: { place: ShelfPlace }) {
      const target = useSyncExternalStore(shelfDrag.subscribe, shelfDrag.get)?.target;
      if (target?.place !== place) return null;
      return place === "open" ? (
        <li className="pult-shelf-drop-line" style={{ top: target.at }} aria-hidden />
      ) : (
        <span
          className="pult-shelf-drop-line pult-shelf-drop-line-tray"
          style={{ left: target.at }}
          aria-hidden
        />
      );
    },
    /** Scrolls the shelf's `element` into view once for each `openShelf` of it. */
    useReveal(shelf: Name, element: RefObject<HTMLElement | null>): void {
      const asked = useSyncExternalStore(shelfOrder.subscribe, () => reveal);
      useEffect(() => {
        if (asked?.shelf !== shelf || asked.serial === revealed) return;
        revealed = asked.serial;
        element.current?.scrollIntoView({ block: "nearest" });
      });
    },
  };
}

/** The Pult tab's shelves, whose tray's rows none of the jumps reach (`jump.ts`). */
const panelShelves = createShelves(ORDER_KEY, loadOrder());
export const {
  shelfOrder,
  shelfDrag,
  closeShelf,
  openShelf,
  maximizeShelf,
  stickAction,
  trayMenu,
  shelfDragHandlers,
  shelfDropHandlers,
  ShelfDropLine,
  useReveal,
} = panelShelves;

/** A left panel shelf's header (`ShelfHeaderFrame`), its icon its tray icon's and its Close, maximize and drag the Pult tab's. */
export function ShelfHeader({
  shelf,
  onClose = () => closeShelf(shelf),
  icon = SHELF_ICONS[shelf].icon,
  onMaximize,
  ...rest
}: Omit<
  ComponentProps<typeof ShelfHeaderFrame>,
  "drag" | "onClose" | "icon" | "stickAction" | "maximized" | "onMaximize"
> & {
  shelf: PanelShelf;
  onClose?: () => void;
  /** A codicon before the label, the shelf's own by default. */
  icon?: string;
  /** Maximize or Minimize, given whether the shelf is maximized; by default the field's (`maximizeShelf`). */
  onMaximize?: (maximized: boolean) => void;
}) {
  const maximized = useSyncExternalStore(shelfOrder.subscribe, shelfOrder.get).maximized === shelf;
  return (
    <ShelfHeaderFrame
      icon={icon}
      onClose={onClose}
      drag={shelfDragHandlers(shelf)}
      stickAction={() => panelShelves.stickAction(shelf)}
      maximized={maximized}
      onMaximize={() =>
        onMaximize === undefined ? maximizeShelf(maximized ? null : shelf) : onMaximize(maximized)
      }
      {...rest}
    />
  );
}

/** A shelf's actions, or, read as its menu opens, those it holds then and the context they run in. */
export type ShelfMenuActions =
  | ReadonlyArray<IAction>
  | (() => { readonly actions: ReadonlyArray<IAction>; readonly context: unknown });

/**
 * A shelf's header in either panel: the `::` grip, its icon and its label,
 * then `status`, then Maximize (or Minimize while `maximized`) and Close; the
 * grip and the buttons show on hover or keyboard focus. A click on the label
 * opens the shelf's menu under it: Stick to top or bottom, then the shelf's
 * `actions`, then its `viewOptions`, checkable (`checked`). `title` is its
 * tooltip; highlighted while `selected`. Dragged anywhere, it moves the shelf
 * (`drag`, `shelfDragHandlers`).
 */
export function ShelfHeaderFrame({
  label,
  title,
  status = null,
  actions = [],
  viewOptions = [],
  onClose,
  stickAction,
  maximized,
  onMaximize,
  icon,
  drag,
  selected = false,
}: {
  label: string;
  title?: string | undefined;
  /** Text after the label, never a button. */
  status?: React.ReactNode;
  actions?: ShelfMenuActions;
  viewOptions?: ReadonlyArray<IAction>;
  onClose: () => void;
  stickAction: () => IAction;
  maximized: boolean;
  onMaximize: () => void;
  icon: string;
  drag: { draggable: boolean; onDragStart(event: React.DragEvent): void; onDragEnd(): void };
  selected?: boolean;
}) {
  const openMenu = (anchor: HTMLElement) => {
    const menu = typeof actions === "function" ? actions() : { actions, context: undefined };
    const groups = [[stickAction()], menu.actions, viewOptions].filter((group) => group.length > 0);
    void showShelfMenu(
      anchor,
      groups.flatMap((group, index) => (index === 0 ? group : [new Separator(), ...group])),
      menu.context,
    );
  };
  const maximize = maximized ? "Minimize" : "Maximize";
  return (
    <div
      className={`pult-shelf-header${selected ? " pult-shelf-header-selected" : ""}${maximized ? " pult-shelf-header-maximized" : ""}`}
      title={title}
      {...drag}
    >
      <i className="codicon codicon-gripper pult-shelf-grip" aria-hidden />
      <ShelfIcon icon={icon} className="pult-shelf-icon" />
      <button
        type="button"
        className="pult-shelf-label"
        aria-haspopup="menu"
        aria-label={`${label} shelf menu`}
        aria-current={selected || undefined}
        onClick={(event) => openMenu(event.currentTarget)}
      >
        {label}
      </button>
      <span className="pult-shelf-spacer" aria-hidden />
      {status}
      <button
        type="button"
        className="pult-shelf-action"
        title={maximize}
        aria-label={`${maximize} the ${label} shelf`}
        onClick={onMaximize}
      >
        <i
          className={`codicon codicon-${maximized ? "screen-normal" : "screen-full"}`}
          aria-hidden
        />
      </button>
      <button
        type="button"
        className="pult-shelf-action"
        title="Close Shelf"
        aria-label={`Close the ${label} shelf`}
        onClick={onClose}
      >
        <i className="codicon codicon-close" aria-hidden />
      </button>
    </div>
  );
}

/** A menu of `actions` at `anchor`, run in `context`: a shelf's title's, its tray icon's, a row's right-click, the top row's Pult menu. */
export async function showShelfMenu(
  anchor: { x: number; y: number } | HTMLElement,
  actions: ReadonlyArray<IAction>,
  context?: unknown,
): Promise<void> {
  const menus = await getService(IContextMenuService);
  menus.showContextMenu({
    getAnchor: () => anchor,
    getActions: () => actions,
    getActionsContext: () => context,
  });
}
