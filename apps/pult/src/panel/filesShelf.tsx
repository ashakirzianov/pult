import {
  getService,
  ICommandService,
  IPaneCompositePartService,
} from "@codingame/monaco-vscode-api";
import { type IAction, toAction } from "@codingame/monaco-vscode-api/vscode/vs/base/common/actions";
import type { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { ViewContainerLocation } from "@codingame/monaco-vscode-api/vscode/vs/workbench/common/views";
import { IEditorService } from "@codingame/monaco-vscode-api/vscode/vs/workbench/services/editor/common/editorService.service";
import { createRoot } from "react-dom/client";

import { modeChoice } from "../mode.ts";
import { explorerSelected, isSwitchingThread, openExplorerFiles } from "../threads/selection.ts";
import {
  EXPLORER_ID,
  exploredEnvironment,
  exploreEnvironment,
  PANEL_ID,
  showThreads,
} from "./explorer.ts";
import { explorerHighlight } from "./jump.ts";
import {
  closeShelf,
  maximizeShelf,
  openShelf,
  SHELF_ICONS,
  ShelfHeaderFrame,
  shelfOrder,
  stickAction,
} from "./shelves.tsx";

/** The tree's own toolbar, the Files shelf's actions while Tree shows, by the commands' ids. */
const TREE_ACTIONS = [
  ["New File...", "workbench.files.action.createFileFromExplorer"],
  ["New Folder...", "workbench.files.action.createFolderFromExplorer"],
  ["Refresh Explorer", "workbench.files.action.refreshFilesExplorer"],
  ["Collapse Folders in Explorer", "workbench.files.action.collapseExplorerFolders"],
] as const;

/** Whether Tree shows: the stock explorer in the sidebar in Pult mode, under the Files shelf's header. */
let treeShown = false;
/**
 * Whether the user maximized the Tree showing (Maximize, or Tree in the
 * menu); a maximize of the shelf's own minimizes when a file is selected. A
 * thread's or Star's checkout in the tree is by hand whatever opened it.
 */
let byHand = false;
/**
 * Why Tree is giving way, where it matters to the Pult tab it gives way to:
 * Opened files chosen draws the shelf maximized; a file selected minimizes it
 * though the file is not among its files yet.
 */
let leaving: "opened files" | "file selected" | undefined;

function run(command: string, ...args: unknown[]): void {
  void getService(ICommandService).then((commands) => commands.executeCommand(command, ...args));
}

/**
 * Tree: the Files shelf maximized on the stock explorer, the Explorer
 * workspace selected with the tree at `environmentId`'s folder, or at every
 * environment's without one, `file` revealed and selected in it. `byHand` is
 * the user's maximize, the button or Tree in the menu; the tray, an
 * environment's row and every other way to the explorer are the shelf's own.
 */
export async function showTree({
  environmentId,
  file,
  byHand: manual,
}: {
  environmentId?: string;
  file?: URI;
  byHand: boolean;
}): Promise<void> {
  byHand = manual;
  await exploreEnvironment(environmentId);
  // In VS Code mode, or with the switch cancelled, no Tree took it.
  if (!treeShown) byHand = false;
  if (file !== undefined)
    await (await getService(ICommandService)).executeCommand("revealInExplorer", file);
}

/**
 * The user's maximize, Maximize on Opened files or Tree in the menu: the
 * file whose row Opened files highlights (`explorerHighlight`) revealed, or
 * with none the tree at the environment explored, whose row it highlights then.
 */
export function showTreeByHand(): Promise<void> {
  const key = explorerHighlight();
  const file = openExplorerFiles.get().files.find((candidate) => candidate.toString() === key);
  return showTree({
    environmentId: file === undefined ? exploredEnvironment.get() : undefined,
    file,
    byHand: true,
  });
}

/** The Files shelf's view options, one checked: Tree, which shows only maximized, and Opened files. */
export function filesViewOptions(tree: boolean): IAction[] {
  return [
    toAction({
      id: "pult-shell.files.tree",
      label: "Tree",
      checked: tree,
      run: () => (tree ? undefined : showTreeByHand()),
    }),
    toAction({
      id: "pult-shell.files.openedFiles",
      label: "Opened files",
      checked: !tree,
      run: () => {
        if (!tree) return;
        leaving = "opened files";
        return showThreads();
      },
    }),
  ];
}

/** The Files shelf's header over Tree, maximized: its Minimize, Close and Opened files go back to the Pult tab. */
function TreeHeader() {
  const { label, icon } = SHELF_ICONS.explorer;
  return (
    <ShelfHeaderFrame
      label={label}
      icon={icon}
      maximized
      onMaximize={() => void showThreads()}
      onClose={() => {
        closeShelf("explorer");
        void showThreads();
      }}
      stickAction={() => stickAction("explorer")}
      actions={TREE_ACTIONS.map(([title, id]) =>
        toAction({ id, label: title, run: () => run(id) }),
      )}
      viewOptions={filesViewOptions(true)}
      drag={{ draggable: false, onDragStart() {}, onDragEnd() {} }}
    />
  );
}

/** The sidebar part's own header slot (`Part.setHeaderArea`), whose height its layout takes from the content's; the workbench uses it only for the activity bar at the top. */
interface PartHeaderSlot {
  readonly headerArea?: HTMLElement | undefined;
  setHeaderArea(element: HTMLElement): void;
  removeHeaderArea(): void;
}

/**
 * Tree: while the stock explorer shows in the sidebar in Pult mode, the
 * Explorer workspace's folders or a thread's or Star's checkout, the Files
 * shelf's header in the sidebar part's header slot, over the whole
 * container, `panel.css` ordering it under the top row and hiding the
 * container's own toolbar; the shelf opened, so it is there when Tree gives
 * way. A file selected in the tree (an editor opened while it shows, outside
 * a thread switch) gives way to the Pult tab, unless the user maximized it
 * or it shows a checkout, not the Explorer workspace.
 * Another selection keeps Tree, at that selection's folders. Leaving Tree
 * for the Pult tab by Opened files draws the shelf maximized there; leaving
 * it any other way (Minimize, Escape, another tab, the panel collapsed)
 * minimizes it, and closes it while it lists no file.
 */
export async function startFilesTree(part: unknown): Promise<void> {
  const slot = part as PartHeaderSlot;
  if (typeof slot.setHeaderArea !== "function" || typeof slot.removeHeaderArea !== "function")
    throw new Error("Pult: the sidebar part has no header slot.");
  const [panes, mode, editors] = await Promise.all([
    getService(IPaneCompositePartService),
    modeChoice(),
    getService(IEditorService),
  ]);
  const host = document.createElement("div");
  host.className = "pult-shelf-slot";
  createRoot(host).render(<TreeHeader />);
  const follow = () => {
    const shown =
      mode.current() === "pult" &&
      panes.getActivePaneComposite(ViewContainerLocation.Sidebar)?.getId() === EXPLORER_ID;
    if (shown === treeShown) return;
    if (shown && slot.headerArea !== undefined)
      todo("shelf header with the activity bar at the top");
    treeShown = shown;
    if (shown) {
      slot.setHeaderArea(host);
      openShelf("explorer");
      return;
    }
    slot.removeHeaderArea();
    const reason = leaving;
    leaving = undefined;
    byHand = false;
    if (shelfOrder.get().closed.includes("explorer")) return;
    if (reason === "opened files") maximizeShelf("explorer");
    else if (reason === undefined && openExplorerFiles.get().files.length === 0)
      closeShelf("explorer");
    else if (shelfOrder.get().maximized === "explorer") maximizeShelf(null);
  };
  panes.onDidPaneCompositeOpen(follow);
  panes.onDidPaneCompositeClose(follow);
  mode.onDidChange(follow);
  editors.onWillOpenEditor(({ editor }) => {
    if (
      !treeShown ||
      byHand ||
      !explorerSelected() ||
      isSwitchingThread() ||
      editor.resource === undefined
    )
      return;
    leaving = "file selected";
    // Without the focus, which the editor's opening places.
    void panes.openPaneComposite(PANEL_ID, ViewContainerLocation.Sidebar, false);
  });
  follow();
}

/** What the Files shelf does not do yet, loud where it is asked for: `grep 'todo('` lists it. */
function todo(reason: string): never {
  throw new Error(`Pult's Files shelf does not do this yet: ${reason}.`);
}
