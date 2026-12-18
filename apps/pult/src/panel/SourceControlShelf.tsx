import {
  getService,
  ICommandService,
  IPaneCompositePartService,
} from "@codingame/monaco-vscode-api";
import {
  type IAction,
  Separator,
  toAction,
} from "@codingame/monaco-vscode-api/vscode/vs/base/common/actions";
import { ViewContainerLocation } from "@codingame/monaco-vscode-api/vscode/vs/workbench/common/views";
import { useRef, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";

import { changedCheckouts, setChangesShelfOpen, showCheckoutChanges } from "../changes/view.ts";
import { modeChoice } from "../mode.ts";
import { pultUri, showThreads } from "./explorer.ts";
import {
  closeShelf,
  openShelf,
  SHELF_ICONS,
  ShelfHeader,
  ShelfHeaderFrame,
  shelfOrder,
  showShelfMenu,
  stickAction,
  useReveal,
} from "./shelves.tsx";

/** The stock Source Control container: the Source Control shelf maximized in Pult mode. */
const SCM_ID = "workbench.view.scm";

function run(command: string, ...args: unknown[]): void {
  void getService(ICommandService).then((commands) => commands.executeCommand(command, ...args));
}

const refreshAction = () =>
  toAction({
    id: "pult-shell.refreshChanges",
    label: "Refresh Changes",
    run: () => run("pult-shell.refreshChanges"),
  });

/**
 * The Source Control shelf minimized: a row per checkout with changes, its
 * source control's name and how many changes Source Control shows of it,
 * in the store's order (`changedCheckouts`), a click opening the shelf
 * maximized on every checkout's changes with that checkout's message box
 * revealed (`showCheckoutChanges`), its right-click Copy Path, the
 * checkout's folder's; with none, one muted line. Maximize opens it
 * maximized on every checkout's changes (`pult-shell.showAllChanges`).
 * Its rows select nothing and are no jumps.
 */
export function SourceControlShelf() {
  const checkouts = useSyncExternalStore(changedCheckouts.subscribe, changedCheckouts.get);
  const element = useRef<HTMLLIElement>(null);
  useReveal("sourceControl", element);
  return (
    <li ref={element} className="pult-shelf pult-shelf-source-control" data-shelf="sourceControl">
      <ShelfHeader
        shelf="sourceControl"
        label={SHELF_ICONS.sourceControl.label}
        onMaximize={() => run("pult-shell.showAllChanges")}
        actions={[refreshAction()]}
      />
      {checkouts.length === 0 ? (
        <p className="pult-source-control-none">No changes</p>
      ) : (
        <ul className="pult-explorer-entries">
          {checkouts.map((checkout) => (
            <li key={checkout.key}>
              <button
                type="button"
                className="pult-explorer-entry"
                title={checkout.root}
                onClick={() => void showCheckoutChanges(checkout.key)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  void showShelfMenu({ x: event.clientX, y: event.clientY }, [
                    toAction({
                      id: "copyFilePath",
                      label: "Copy Path",
                      run: () =>
                        run("copyFilePath", pultUri(checkout.environmentId, checkout.root)),
                    }),
                  ]);
                }}
              >
                <i className="codicon codicon-repo" aria-hidden />
                <span className="pult-explorer-entry-name">{checkout.name}</span>
                <span className="pult-explorer-entry-detail pult-source-control-count">
                  {checkout.files}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** The stock container's toolbar as the workbench builds it (`PaneComposite`), merged views' actions included, and the context it runs them in. */
interface ContainerToolbar {
  getActions(): readonly IAction[];
  getSecondaryActions(): readonly IAction[];
  getActionsContext(): unknown;
}

/**
 * What the stock Source Control container's toolbar holds as the menu opens,
 * which Pult mode does not draw (`src/style.css`): Views, which brings Graph
 * back, View as Tree or List, View & Sort, and while Changes is the only
 * view, merged into the container, that view's own actions, its Refresh
 * Changes left out for the shelf's own. Read off the open container, so
 * nothing of the stock view is called.
 */
function containerActions(panes: IPaneCompositePartService): {
  actions: IAction[];
  context: unknown;
} {
  const composite = panes.getActivePaneComposite(ViewContainerLocation.Sidebar);
  if (composite?.getId() !== SCM_ID)
    throw new Error("Pult: the Source Control shelf's header shows over another container.");
  const toolbar = composite as unknown as Partial<ContainerToolbar>;
  if (
    typeof toolbar.getActions !== "function" ||
    typeof toolbar.getSecondaryActions !== "function" ||
    typeof toolbar.getActionsContext !== "function"
  )
    throw new Error("Pult: the Source Control container lists no toolbar actions.");
  const own = refreshAction().id;
  return {
    actions: Separator.join(
      toolbar.getActions().filter((action) => action.id !== own),
      [...toolbar.getSecondaryActions()],
    ),
    context: toolbar.getActionsContext(),
  };
}

/**
 * The Source Control shelf's header over the stock view, maximized: its
 * Minimize and Close go back to the Pult tab; its menu holds Refresh Changes
 * and the container's toolbar (`containerActions`).
 */
function MaximizedHeader({ panes }: { panes: IPaneCompositePartService }) {
  const { label, icon } = SHELF_ICONS.sourceControl;
  return (
    <ShelfHeaderFrame
      label={label}
      icon={icon}
      maximized
      onMaximize={() => void showThreads()}
      onClose={() => {
        closeShelf("sourceControl");
        void showThreads();
      }}
      stickAction={() => stickAction("sourceControl")}
      actions={() => {
        const container = containerActions(panes);
        return {
          actions: Separator.join([refreshAction()], container.actions),
          context: container.context,
        };
      }}
      drag={{ draggable: false, onDragStart() {}, onDragEnd() {} }}
    />
  );
}

/** The sidebar part's own header slot (`Part.setHeaderArea`), as `filesShelf.tsx` reads it. */
interface PartHeaderSlot {
  readonly headerArea?: HTMLElement | undefined;
  setHeaderArea(element: HTMLElement): void;
  removeHeaderArea(): void;
}

/**
 * The Source Control shelf maximized: while the stock Source Control shows
 * in the sidebar in Pult mode, however it was opened (the tray, Show All
 * Changes, a thread's Changes shelf, Show Source Control), the shelf's header in the
 * sidebar part's header slot over the whole container, as the Files shelf's
 * Tree has it (`panel.css`), and the shelf opened, so it is there when the
 * view gives way. The view gives way by Minimize, Escape, another tab or
 * another shelf, the shelf staying open, minimized; a change selected, and
 * the panel collapsed and expanded, keep it. The slot is one: the workbench
 * closes one container before it opens the next, so the Files shelf's
 * header has left it when this one takes it. While the shelf is open, the
 * changes view reads every checkout its list may name (`setChangesShelfOpen`).
 */
export async function startSourceControlShelf(part: unknown): Promise<void> {
  const slot = part as PartHeaderSlot;
  if (typeof slot.setHeaderArea !== "function" || typeof slot.removeHeaderArea !== "function")
    throw new Error("Pult: the sidebar part has no header slot.");
  const [panes, mode] = await Promise.all([getService(IPaneCompositePartService), modeChoice()]);
  const host = document.createElement("div");
  host.className = "pult-shelf-slot";
  createRoot(host).render(<MaximizedHeader panes={panes} />);
  let shown = false;
  const follow = () => {
    const showing =
      mode.current() === "pult" &&
      panes.getActivePaneComposite(ViewContainerLocation.Sidebar)?.getId() === SCM_ID;
    if (showing === shown) return;
    if (showing && slot.headerArea !== undefined)
      todo("shelf header with the activity bar at the top");
    shown = showing;
    if (!showing) return slot.removeHeaderArea();
    slot.setHeaderArea(host);
    openShelf("sourceControl");
  };
  panes.onDidPaneCompositeOpen(follow);
  panes.onDidPaneCompositeClose(follow);
  mode.onDidChange(follow);
  // A reload may restore Source Control: followed off the page's boot, so the todo throws there as from the events, the boot going on.
  queueMicrotask(follow);
  const followOpen = () => setChangesShelfOpen(!shelfOrder.get().closed.includes("sourceControl"));
  shelfOrder.subscribe(followOpen);
  followOpen();
}

/** What the Source Control shelf does not do yet, loud where it is asked for: `grep 'todo('` lists it. */
function todo(reason: string): never {
  throw new Error(`Pult's Source Control shelf does not do this yet: ${reason}.`);
}
