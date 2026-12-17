import {
  getService,
  ICommandService,
  IContextKeyService,
  ILifecycleService,
  INotificationService,
  IPaneCompositePartService,
  IStorageService,
  IViewDescriptorService,
  IWorkspaceContextService,
  IWorkspaceEditingService,
  type ServicesAccessor,
} from "@codingame/monaco-vscode-api";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import {
  Action2,
  isIMenuItem,
  MenuId,
  MenuRegistry,
  registerAction2,
} from "@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions";
import {
  ContextKeyExpr,
  RawContextKey,
} from "@codingame/monaco-vscode-api/vscode/vs/platform/contextkey/common/contextkey";
import {
  StorageScope,
  StorageTarget,
} from "@codingame/monaco-vscode-api/vscode/vs/platform/storage/common/storage";
import { getVisbileViewContextKey } from "@codingame/monaco-vscode-api/vscode/vs/workbench/common/contextkeys";
import { ViewContainerLocation } from "@codingame/monaco-vscode-api/vscode/vs/workbench/common/views";
import { VIEW_ID as FILE_VIEW_ID } from "@codingame/monaco-vscode-api/vscode/vs/workbench/contrib/files/common/files";
import { LifecyclePhase } from "@codingame/monaco-vscode-api/vscode/vs/workbench/services/lifecycle/common/lifecycle";

import { checkoutName, checkoutsOf } from "../changes/checkouts.ts";
import { pickEnvironment } from "../connection/commands.ts";
import { connection } from "../connection/index.ts";
import {
  commonParent,
  folderShows,
  namesEnvironment,
  projectsUnder,
  PULT_SCHEME,
  relativeTo,
  toHostPath,
  toUriPath,
} from "../files/paths.ts";
import { environmentHome } from "../files/server.ts";
import { knownRoots, projectRootPaths } from "../files/workspace.ts";
import { VSCodeModeContext } from "../mode.ts";
import { isHiddenProject } from "../stars/hidden.ts";
import { starStore } from "../stars/model.ts";
import { type ProjectIconSource, threadProjectIcon } from "../threads/projectIcon.ts";
import {
  type DraftSelection,
  explorerSelected,
  onDidSelectThread,
  openExplorerFiles,
  selectionTarget,
  selectExplorer,
  type ThreadSelection,
} from "../threads/selection.ts";
import { type ShellThread, threadStore } from "../threads/store.ts";
import { closeShelf, openShelf, shelfOrder } from "./shelves.tsx";

/** The panel's own view container, and its one view, in the sidebar: the Pult tab. */
export const PANEL_ID = "pult.panel";
const EXPLORER_ID = "workbench.view.explorer";
const EXPLORER_HEADER_ACTIONS = [
  "workbench.files.action.createFileFromExplorer",
  "workbench.files.action.createFolderFromExplorer",
  "workbench.files.action.collapseExplorerFolders",
];

/** Route Explorer's file actions to its container title, even with Outline or Timeline open. */
export function registerExplorerHeaderActions(): void {
  const viewItems = MenuRegistry.getMenuItems(MenuId.ViewTitle);
  for (const id of EXPLORER_HEADER_ACTIONS) {
    const item = viewItems.find((entry) => isIMenuItem(entry) && entry.command.id === id);
    if (item === undefined || !isIMenuItem(item))
      throw new Error(`Pult: Explorer title action ${id} is missing.`);
    MenuRegistry.appendMenuItem(MenuId.ViewContainerTitle, {
      ...item,
      when: ContextKeyExpr.and(
        ContextKeyExpr.equals("viewContainer", EXPLORER_ID),
        ContextKeyExpr.has(getVisbileViewContextKey(FILE_VIEW_ID)),
        VSCodeModeContext.toNegated(),
      ),
    });
    item.when = ContextKeyExpr.and(item.when, VSCodeModeContext);
  }
}

/** The explorer container's other views, which the Explorer tab does not show. */
const HIDDEN_VIEW_IDS = ["outline", "timeline", "workbench.explorer.openEditorsView"];

/**
 * What the Explorer tab is rooted at, as the user chose it: the selected
 * thread's root alone, shown as a card above the tree that clears it, or
 * each held environment's folder (`environmentFolder`). Kept in workspace storage;
 * `thread` until the user clears it.
 */
type Scope = "thread" | "environment";
const SCOPE_STORAGE_KEY = "pult.shell.explorerScope";
let scope: Scope = "thread";

/** The scope in effect, `environment` while the scope's thread has no root: the toggle's state. */
const ScopeContext = new RawContextKey<Scope>("pult.explorerScope", "environment");
/** Whether the scope's thread has a root to narrow to: the toggle's precondition. */
const ThreadHasFolderContext = new RawContextKey<boolean>("pult.threadHasFolder", false);

/** The thread or draft selected last, the thread scope's; while the Explorer workspace is selected, the scope's folders are the environments' regardless. */
let lastSelected: ThreadSelection | DraftSelection | undefined;

interface Folder {
  readonly uri: URI;
  readonly name: string;
}

/**
 * The environment whose entry on the Explorer shelf was clicked last, while
 * the Explorer workspace stays selected: with several environments held the
 * folders narrow to its folder alone, the filter's card showing it. Another
 * selection, or the filter's clear, forgets it.
 */
let explored: string | undefined;
const exploredListeners = new Set<() => void>();

/** The environment explored, for `useSyncExternalStore`: the shelf highlights its entry while no listed file is active. */
export const exploredEnvironment = {
  get: () => explored,
  subscribe(listener: () => void): () => void {
    exploredListeners.add(listener);
    return () => exploredListeners.delete(listener);
  },
};

function setExplored(next: string | undefined): void {
  if (next === explored) return;
  explored = next;
  for (const listener of exploredListeners) listener();
}

/** The environment whose folder the folders narrow to: the one explored, while the Explorer workspace is selected and the page holds it and another. */
function narrowedEnvironment(): string | undefined {
  if (explored === undefined || !explorerSelected() || threadStore.get().environments.length < 2)
    return undefined;
  return threadStore.environment(explored) === undefined ? undefined : explored;
}

/**
 * The Explorer workspace with the Explorer tab at `environmentId`'s folder, or
 * at every environment's without one: the Explorer shelf's header and environment entries.
 */
export async function exploreEnvironment(environmentId: string | undefined): Promise<void> {
  setExplored(environmentId);
  // The selection re-roots the folders.
  await selectExplorer(true);
}

/** The wait for the Explorer tab to give way after the Explorer shelf's tray icon opened it (`openExplorerShelf`). */
let provisional: { dispose(): void } | undefined;

/**
 * The Explorer shelf's tray icon: the shelf opened, and the Explorer tab at
 * every environment's folder with it; the shelf closed again if the sidebar
 * switches from the tab while the Explorer workspace has no open file, so a
 * look at the folders leaves the panel and the tray as they were, its icon
 * back in its place, save a maximized shelf, which the opening minimized.
 */
export async function openExplorerShelf(): Promise<void> {
  provisional?.dispose();
  if (!shelfOrder.get().closed.includes("explorer"))
    throw new Error("Pult: the Explorer shelf's tray icon opened a shelf that is not closed.");
  openShelf("explorer");
  await exploreEnvironment(undefined);
  const panes = await getService(IPaneCompositePartService);
  const listener = panes.onDidPaneCompositeOpen(() => {
    if (panes.getActivePaneComposite(ViewContainerLocation.Sidebar)?.getId() === EXPLORER_ID)
      return;
    wait.dispose();
    if (openExplorerFiles.get().files.length === 0) closeShelf("explorer");
  });
  const wait = {
    dispose() {
      listener.dispose();
      if (provisional === wait) provisional = undefined;
    },
  };
  provisional = wait;
}

/** The Pult tab, the threads' and the Explorer shelf's. */
export async function showThreads(): Promise<void> {
  await (
    await getService(IPaneCompositePartService)
  ).openPaneComposite(PANEL_ID, ViewContainerLocation.Sidebar, true);
}

/**
 * The Explorer tab, narrowed to the selected thread's checkout, its worktree
 * else its project's root, or to `thread`'s (a Star's child's, whose tab's
 * Thread shelf names it, the selection being the Star) until the selection
 * changes or the command runs again naming none: the root is the workspace's only folder then, as the explorer
 * shows the workspace's folders and the page's `pult:` provider serves them
 * (`src/files/`). A thread with no checkout cannot narrow; its card says so.
 */
async function openThreadExplorer(thread?: ThreadSelection): Promise<void> {
  lastSelected = thread ?? selectionTarget() ?? lastSelected;
  if (threadRootOfScope() === undefined) {
    (await getService(INotificationService)).info(
      "Pult: the selected thread has no project folder to explore.",
    );
    return;
  }
  await openExplorer("thread");
}

/** The Explorer tab at every held environment's folder: the filter's card clears to it, a narrowed environment's to the Explorer workspace's folders. */
function openEnvironmentExplorer(): Promise<void> {
  return narrowedEnvironment() === undefined
    ? openExplorer("environment")
    : exploreEnvironment(undefined);
}

/** Flips the scope in effect, and shows the Explorer tab. */
function toggleExplorerScope(): Promise<void> {
  return effectiveRoot() === undefined ? openThreadExplorer() : openEnvironmentExplorer();
}

/** Sets the scope and its folders, then shows the Explorer tab; a failure, already notified, leaves the scope as it was. */
async function openExplorer(next: Scope): Promise<void> {
  const previous = scope;
  await setScope(next);
  if (!(await reroot())) {
    if (scope === next) await setScope(previous);
    return;
  }
  if (scope !== next) return;
  await (
    await getService(IPaneCompositePartService)
  ).openPaneComposite(EXPLORER_ID, ViewContainerLocation.Sidebar, true);
}

async function setScope(next: Scope): Promise<void> {
  scope = next;
  (await getService(IStorageService)).store(
    SCOPE_STORAGE_KEY,
    next,
    StorageScope.WORKSPACE,
    StorageTarget.MACHINE,
  );
}

/**
 * The thread's checkout (`checkoutRoot`): its worktree, else its project's
 * root, named as the changes view names the checkout (`checkoutName`). A
 * worktree gone from the host narrows all the same, its folder marked gone
 * by the provider, never the main checkout's files.
 */
function threadFolder(thread: ShellThread): Folder | undefined {
  const { checkoutRoot, projectRoot } = thread;
  if (checkoutRoot === null) return undefined;
  const worktree =
    projectRoot !== null && toUriPath(checkoutRoot) === toUriPath(projectRoot)
      ? null
      : { branch: thread.branch };
  return {
    uri: pultUri(thread.environmentId, checkoutRoot),
    name: checkoutName({ ...thread, root: checkoutRoot, worktree }),
  };
}

/**
 * The environment's folder: the closest directory above its projects, which
 * the explorer lists only the way to (`folderShows`), or its home while it
 * has none. Named by its place in the home, `~` or `~/repos`, or by its
 * path outside it, or while the page holds several by the environment's
 * name, as the cards' chips name it.
 */
async function environmentFolder(environmentId: string): Promise<Folder> {
  const home = await environmentHome(environmentId).then(toUriPath, (error: unknown) => {
    if (knownRoots(environmentId).length === 0) throw error;
    return undefined;
  });
  // The projects' roots alone: a worktree elsewhere, as under `~/.t3/worktrees`, would lift the folder to the home.
  const path = commonParent(projectRootPaths(environmentId)) ?? home;
  if (path === undefined) throw new Error("The environment has no projects and no home folder.");
  const inHome = home === undefined ? undefined : relativeTo(home, path);
  const placed = inHome === undefined ? toHostPath(path) : inHome === "" ? "~" : `~/${inHome}`;
  return {
    uri: pultUri(environmentId, path),
    name: threadStore.distinguishing(environmentId) ?? placed,
  };
}

/**
 * The worktrees of the environment's unsettled threads that its folder does
 * not show (`folderShows`), each a folder of its own: T3's worktrees live
 * outside the projects' folder (`~/.t3/worktrees`). Named as the changes
 * view names the checkout, and while the page holds several environments
 * with the environment's name after it, as Open Project names folders. A
 * settled thread's worktree, one storage cleanup removes, is none.
 */
function worktreeFolders(environmentId: string, folder: Folder): Folder[] {
  const roots = knownRoots(environmentId);
  const label = threadStore.distinguishing(environmentId);
  const threads = threadStore
    .get()
    .threads.filter(
      (thread) => !thread.settled && namesEnvironment(thread.environmentId, environmentId),
    );
  return checkoutsOf({ projects: [], threads }, isHiddenProject).flatMap((checkout) => {
    if (checkout.worktree === null || folderShows(folder.uri.path, roots, toUriPath(checkout.root)))
      return [];
    const name = checkoutName(checkout);
    return [
      {
        uri: pultUri(environmentId, checkout.root),
        name: label === undefined ? name : `${name} (${label})`,
      },
    ];
  });
}

/**
 * The root of the scope's thread, the selected one, in its environment, or
 * for a draft of a new thread its project's; undefined for none, a thread
 * gone, one of an environment the page no longer holds, or while the
 * Explorer workspace is selected.
 */
function threadRootOfScope(): Folder | undefined {
  if (lastSelected === undefined || explorerSelected()) return undefined;
  const { environmentId } = lastSelected;
  if ("projectId" in lastSelected) {
    const project = threadStore.project(environmentId, lastSelected.projectId);
    return project?.root == null
      ? undefined
      : { uri: pultUri(environmentId, project.root), name: project.name };
  }
  const thread = threadStore.thread(environmentId, lastSelected.threadId);
  return thread === undefined ? undefined : threadFolder(thread);
}

/** The one root the folders narrow to, or undefined for the environment's: the thread scope falls back to it while its thread has no root. */
function effectiveRoot(): Folder | undefined {
  return scope === "thread" ? threadRootOfScope() : undefined;
}

/** A host path as a `pult:` URI, as the page's provider serves it (`src/files/`). */
export function pultUri(environmentId: string, hostPath: string): URI {
  return URI.from({ scheme: PULT_SCHEME, authority: environmentId, path: toUriPath(hostPath) });
}

/** A folder's identity: the URI's string form, which lowercases the authority as stored folders have it. */
const keyOf = (uri: URI) => uri.toString();

let rerooting = Promise.resolve(true);
/** True while `reroot` changes the folders, so a change from elsewhere tells itself apart. */
let updating = false;
/** Sets the context keys and the filter to the scope in effect; set once the workbench is up. */
let updateContextKeys = () => {};

/**
 * Sets the workspace folders to the scope's, one update at a time: each reads
 * the scope and the folders when its turn comes, after the previous update
 * has landed. The thread scope narrows them to the selected thread's
 * checkout (`threadFolder`); the Explorer workspace narrows them to the
 * explored environment's folder (`narrowedEnvironment`) and its worktree
 * folders, while that folder can be had; the environment scope, and the
 * thread scope of a thread without one, set each held environment's folder
 * (`environmentFolder`), then its worktree folders (`worktreeFolders`),
 * keeping a folder of the held environments already there that its
 * environment's does not list, that is above none of its projects and
 * that is no worktree the store knows, which are the worktree folders'
 * alone, so a thread settling drops its folder (one "Pult: Open Project"
 * added, until the store lists its project; a deleted thread's worktree,
 * which the store no longer names, stays, marked gone), or all of its
 * folders while its environment's cannot be had; a folder is renamed as
 * the number of environments makes its name carry its environment's or
 * not. Before the restored selection is known, the thread scope leaves
 * the folders as they are. A failure is notified. Resolves to
 * whether the folders are the scope's.
 */
function reroot(): Promise<boolean> {
  rerooting = rerooting.then(update).catch(async (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    (await getService(INotificationService)).error(
      `Pult could not set the explorer's folders: ${message}`,
    );
    return false;
  });
  return rerooting;

  async function update(): Promise<boolean> {
    updateContextKeys();
    const { environments } = threadStore.get();
    // Nothing to narrow to until the restored selection is known: the folders stay as the workspace kept them.
    if (
      environments.length === 0 ||
      (scope === "thread" && lastSelected === undefined && !explorerSelected())
    )
      return true;
    const narrowed = narrowedEnvironment();
    const narrowedRoot =
      narrowed === undefined ? undefined : await environmentFolder(narrowed).catch(() => undefined);
    if (narrowed !== undefined) {
      setFilter(
        narrowedRoot === undefined
          ? undefined
          : { kind: "environment", environment: narrowedRoot.name, path: narrowedRoot.uri.path },
      );
    }
    const root = effectiveRoot();
    const current = (await getService(IWorkspaceContextService)).getWorkspace().folders;
    const wanted = new Map<string, Folder>();
    // The thread's root keeps its folder, and its tree, under whichever name it has.
    if (root !== undefined)
      wanted.set(
        keyOf(root.uri),
        current.find((folder) => keyOf(folder.uri) === keyOf(root.uri)) ?? root,
      );
    else if (narrowed !== undefined && narrowedRoot !== undefined) {
      for (const folder of [narrowedRoot, ...worktreeFolders(narrowed, narrowedRoot)])
        wanted.set(keyOf(folder.uri), folder);
    } else {
      // An environment whose folder cannot be had (no projects listed yet and its server not answering) keeps its folders as they are.
      const environmentFolders = (
        await Promise.all(
          environments.map((environment) =>
            environmentFolder(environment.id).then(
              (folder) => ({ environmentId: environment.id, folder }),
              () => undefined,
            ),
          ),
        )
      ).filter((held) => held !== undefined);
      for (const { folder } of environmentFolders) wanted.set(keyOf(folder.uri), folder);
      // The worktrees after every environment's folder.
      for (const { environmentId, folder: own } of environmentFolders)
        for (const folder of worktreeFolders(environmentId, own))
          wanted.set(keyOf(folder.uri), folder);
      const held = new Set(environments.map((environment) => environment.id.toLowerCase()));
      for (const folder of current) {
        if (
          folder.uri.scheme !== PULT_SCHEME ||
          !held.has(folder.uri.authority.toLowerCase()) ||
          wanted.has(keyOf(folder.uri))
        )
          continue;
        const own = environmentFolders.find((candidate) =>
          namesEnvironment(folder.uri.authority, candidate.environmentId),
        )?.folder;
        const roots = knownRoots(folder.uri.authority);
        // A worktree the store knows is the worktree folders' alone: one of a thread settled since is dropped.
        const projects = projectRootPaths(folder.uri.authority);
        if (roots.includes(folder.uri.path) && !projects.includes(folder.uri.path)) continue;
        // A folder above projects is a former environment folder; the projects show under the current one.
        const listed =
          own !== undefined &&
          (folderShows(own.uri.path, roots, folder.uri.path) ||
            projectsUnder(folder.uri.path, roots).length > 0);
        if (!listed) wanted.set(keyOf(folder.uri), folder);
      }
    }
    // A folder kept under another name is replaced.
    const renamed = (folder: Folder) => {
      const next = wanted.get(keyOf(folder.uri));
      return next !== undefined && next.name !== folder.name;
    };
    const present = new Map(current.map((folder) => [keyOf(folder.uri), folder]));
    const remove = current
      .filter((folder) => !wanted.has(keyOf(folder.uri)) || renamed(folder))
      .map((folder) => folder.uri);
    const add = [...wanted.entries()].flatMap(([key, folder]) => {
      const existing = present.get(key);
      return existing === undefined || renamed(existing) ? [folder] : [];
    });
    const editing = await getService(IWorkspaceEditingService);
    updating = true;
    try {
      // Replacing every folder is one update; a folder kept stays in place, its tree as it was.
      if (add.length > 0 && remove.length === current.length)
        await editing.updateFolders(0, current.length, add, true);
      else {
        if (remove.length > 0) await editing.removeFolders(remove, true);
        if (add.length > 0) await editing.addFolders(add, true);
      }
    } finally {
      updating = false;
    }
    return true;
  }
}

/**
 * Keeps the folders to the scope once the workbench is up. The scope follows
 * the selection, and a folder added from elsewhere while it is narrowed
 * widens it to the environments' and is revealed there. Every change to the
 * thread model re-roots, so a thread gone or rootless falls back to the
 * environment's, and the filter follows the root in effect. The Explorer tab, however
 * opened (Cmd+Shift+E, Reveal in Explorer, its tab), shows the scope as it is,
 * with the file view alone. Waits for the workbench to have restored its parts.
 */
export async function followExplorerScope(): Promise<void> {
  await (await getService(ILifecycleService)).when(LifecyclePhase.Restored);
  const stored = (await getService(IStorageService)).get(SCOPE_STORAGE_KEY, StorageScope.WORKSPACE);
  if (stored === "thread" || stored === "environment") scope = stored;
  const contextKeys = await getService(IContextKeyService);
  const scopeKey = ScopeContext.bindTo(contextKeys);
  const hasFolderKey = ThreadHasFolderContext.bindTo(contextKeys);
  updateContextKeys = () => {
    const root = effectiveRoot();
    scopeKey.set(root === undefined ? "environment" : "thread");
    hasFolderKey.set(threadRootOfScope() !== undefined);
    // A narrowed environment's filter waits for its folder (`reroot`).
    if (narrowedEnvironment() === undefined)
      setFilter(root === undefined ? undefined : filterOfScope(root));
  };
  const viewDescriptors = await getService(IViewDescriptorService);
  const explorer = viewDescriptors.getViewContainerById(EXPLORER_ID);
  if (explorer !== null) {
    const model = viewDescriptors.getViewContainerModel(explorer);
    for (const id of HIDDEN_VIEW_IDS) model.setVisible(id, false);
  }
  const followSelection = () => {
    lastSelected = selectionTarget() ?? lastSelected;
  };
  followSelection();
  onDidSelectThread(() => {
    followSelection();
    if (!explorerSelected()) setExplored(undefined);
    void reroot();
  });
  // A folder added from elsewhere ("Pult: Open Project") while the folders are narrowed widens them, and shows the folder, under its environment's if that lists it.
  const commands = await getService(ICommandService);
  (await getService(IWorkspaceContextService)).onDidChangeWorkspaceFolders(({ added }) => {
    const folder = added[0];
    if (updating || folder === undefined) return;
    const reveal = (rerooted: boolean) =>
      rerooted && commands.executeCommand("revealInExplorer", folder.uri);
    if (narrowedEnvironment() !== undefined) {
      setExplored(undefined);
      void reroot().then(reveal);
    } else if (effectiveRoot() !== undefined)
      void setScope("environment").then(reroot).then(reveal);
  });
  // A Star's conversation moves from thread to thread, and wakes from its draft, as the store changes.
  const follow = () => {
    followSelection();
    void reroot();
  };
  threadStore.subscribe(follow);
  starStore.subscribe(follow);
  await reroot();
}

/**
 * What the filter's card shows while the folders are narrowed
 * (`filterCard.tsx`): to a thread's root, the root's project, with its icon,
 * and the thread's title when a thread, not a draft of a new one, narrowed
 * them; to an environment's folder, the folder's name. `path` is the
 * root's, as its URI has it.
 */
export type ExplorerFilter =
  | {
      readonly kind: "thread";
      readonly project: ProjectIconSource;
      readonly threadTitle: string | undefined;
      readonly path: string;
    }
  | { readonly kind: "environment"; readonly environment: string; readonly path: string };

let filter: ExplorerFilter | undefined;
const filterListeners = new Set<() => void>();

/** The filter in effect, for `useSyncExternalStore`: the same object until what it shows changes. */
export const explorerFilter = {
  get: () => filter,
  subscribe(listener: () => void): () => void {
    filterListeners.add(listener);
    return () => filterListeners.delete(listener);
  },
};

function setFilter(next: ExplorerFilter | undefined): void {
  if (JSON.stringify(next) === JSON.stringify(filter)) return;
  filter = next;
  for (const listener of filterListeners) listener();
}

/** The filter for the scope's thread or draft, narrowed to `root`. */
function filterOfScope(root: Folder): ExplorerFilter {
  const path = root.uri.path;
  if (lastSelected !== undefined && "threadId" in lastSelected) {
    const thread = threadStore.thread(lastSelected.environmentId, lastSelected.threadId);
    if (thread !== undefined)
      return {
        kind: "thread",
        project: threadProjectIcon(thread),
        threadTitle: thread.title,
        path,
      };
  }
  const project =
    lastSelected !== undefined && "projectId" in lastSelected
      ? threadStore.project(lastSelected.environmentId, lastSelected.projectId)
      : undefined;
  const source = project ?? {
    environmentId: root.uri.authority,
    name: root.name,
    root: null,
    icon: null,
    faviconPath: null,
  };
  return { kind: "thread", project: source, threadTitle: undefined, path };
}

/**
 * The panel's tab commands for the palette: `pult-shell.showThreads`, the
 * explorers' (the environment's also the filter's clear),
 * `pult-shell.exploreEnvironment [environmentId]`, the Explorer shelf's
 * environment entries (a pick of the held ones without an id, while there
 * are several), and `pult-shell.toggleExplorerScope`.
 */
export function registerExplorerCommands(): void {
  const category = { value: "Pult", original: "Pult" };
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: "pult-shell.showThreads",
          title: { value: "Show Pult Tab", original: "Show Pult Tab" },
          category,
          f1: true,
        });
      }

      run(): Promise<void> {
        return showThreads();
      }
    },
  );
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: "pult-shell.openThreadExplorer",
          title: { value: "Open Thread Explorer", original: "Open Thread Explorer" },
          category,
          f1: true,
        });
      }

      run(_accessor: unknown, environmentId: unknown, threadId: unknown): Promise<void> {
        return openThreadExplorer(
          typeof environmentId === "string" && typeof threadId === "string"
            ? { environmentId, threadId }
            : undefined,
        );
      }
    },
  );
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: "pult-shell.openEnvironmentExplorer",
          title: { value: "Open Environment Explorer", original: "Open Environment Explorer" },
          category,
          f1: true,
        });
      }

      run(): Promise<void> {
        return openEnvironmentExplorer();
      }
    },
  );
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: "pult-shell.exploreEnvironment",
          title: { value: "Explore Environment…", original: "Explore Environment…" },
          category,
          f1: true,
        });
      }

      async run(_accessor: ServicesAccessor, environmentId?: unknown): Promise<void> {
        if (typeof environmentId === "string") return exploreEnvironment(environmentId);
        const picked = await pickEnvironment(
          connection.environments,
          "Explore an environment's projects",
        );
        if (picked !== undefined) await exploreEnvironment(picked.environmentId);
      }
    },
  );
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: "pult-shell.toggleExplorerScope",
          title: {
            value: "Explorer: Only This Thread's Folder",
            original: "Explorer: Only This Thread's Folder",
          },
          category,
          toggled: ScopeContext.isEqualTo("thread"),
          f1: true,
          precondition: ThreadHasFolderContext,
        });
      }

      run(): Promise<void> {
        return toggleExplorerScope();
      }
    },
  );
}
