import {
  getService,
  ICommandService,
  IContextKeyService,
  type IEditorGroup,
  IEditorGroupsService,
  IHistoryService,
  IInstantiationService,
  INotificationService,
  IQuickInputService,
  IStorageService,
  type ServicesAccessor,
  IWorkbenchLayoutService,
} from "@codingame/monaco-vscode-api";
import { type EditorInput } from "@codingame/monaco-vscode-workbench-service-override/common";
import { Codicon } from "@codingame/monaco-vscode-api/vscode/vs/base/common/codicons";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { KeyCode, KeyMod } from "@codingame/monaco-vscode-api/vscode/vs/base/common/keyCodes";
import {
  Action2,
  MenuId,
  registerAction2,
} from "@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions";
import {
  ContextKeyExpr,
  RawContextKey,
} from "@codingame/monaco-vscode-api/vscode/vs/platform/contextkey/common/contextkey";
import { KeybindingWeight } from "@codingame/monaco-vscode-api/vscode/vs/platform/keybinding/common/keybindingsRegistry";
import {
  StorageScope,
  StorageTarget,
} from "@codingame/monaco-vscode-api/vscode/vs/platform/storage/common/storage";
import { EditorActivation } from "@codingame/monaco-vscode-api/vscode/vs/platform/editor/common/editor";
import { GroupModelChangeKind } from "@codingame/monaco-vscode-api/vscode/vs/workbench/common/editor";
import { GroupsOrder } from "@codingame/monaco-vscode-api/vscode/vs/workbench/services/editor/common/editorGroupsService";
import { IEditorService } from "@codingame/monaco-vscode-api/vscode/vs/workbench/services/editor/common/editorService.service";

import { keepsDrafts, serverDraft } from "../drafts/model.ts";
import { SettingsInput } from "../settings/pane.tsx";
import { isHiddenProject } from "../stars/hidden.ts";
import { starById, starOfProject, starOfThread, starTarget } from "../stars/model.ts";
import { HasStarContext, pickStar } from "../stars/commands.ts";
import { starEnabled } from "../stars/settings.ts";
import {
  DraftInput,
  isLeadTab,
  type LeadTab,
  onDidPromoteDraft,
  StarInput,
  StarThreadInput,
  ThreadInput,
} from "./pane.tsx";
import { PlaceHistory } from "./navigation.ts";
import { nextAfterParking } from "./parking.ts";
import {
  isSubagent,
  scopedKey,
  type ShellProject,
  type ShellThread,
  type ShelfName,
  threadStore,
} from "./store.ts";

/** The thread whose tabs the editor part shows, in the environment it belongs to. */
export interface ThreadSelection {
  readonly environmentId: string;
  readonly threadId: string;
}

/** A server's draft of a new thread (`draft`, its id), as many as a project holds; without `draft`, the project's own draft upstream's handler makes, for the moment before it becomes a server's (`view/drafts.ts`, `adoptDraft`). */
export interface DraftSelection {
  readonly environmentId: string;
  readonly projectId: string;
  readonly draft?: string;
}

/** The Explorer workspace: files opened under no thread, their tabs a set of their own. */
interface ExplorerSelection {
  readonly explorer: true;
}

const EXPLORER: ExplorerSelection = { explorer: true };

/** A Star (`src/stars/`): its one tab set across the threads that hold its conversation, led by its tab. */
interface StarSelection {
  readonly starId: string;
}

type Selection = ThreadSelection | DraftSelection | ExplorerSelection | StarSelection;

function isDraft(selection: Selection | undefined): selection is DraftSelection {
  return typeof selection === "object" && "projectId" in selection;
}

function isExplorer(selection: Selection | undefined): selection is ExplorerSelection {
  return typeof selection === "object" && "explorer" in selection;
}

function isStar(selection: Selection | undefined): selection is StarSelection {
  return typeof selection === "object" && "starId" in selection;
}

const STORAGE_KEY = "pult.shell.selectedThread";
/** The Explorer workspace's open files, as last seen while it was selected: the Explorer shelf lists them. */
const EXPLORER_FILES_KEY = "pult.shell.explorerFiles";
/** The files closed from the Explorer shelf while another selection showed, whose tabs close when the Explorer workspace is next selected. */
const EXPLORER_CLOSING_KEY = "pult.shell.explorerFilesClosing";
/** What the shell stored while Settings was a selection of its own (until 2026-10-28), cleared at startup. */
const RETIRED_BEFORE_SETTINGS_KEY = "pult.shell.beforeSettings";
const RETIRED_SETTINGS_WORKING_SET = "pult.settings";

/** Whether the selected thread is a subagent's: the thread tab's title then offers its way back to the parent. */
const SubagentSelectedContext = new RawContextKey<boolean>("pult.subagentSelected", false);

const SHELF_LABELS: Record<ShelfName, string> = {
  pinned: "Pinned",
  active: "Active",
  working: "Working",
  snoozed: "Snoozed",
  settled: "Settled",
};

/** The selected thread's parent, when the selected thread is a subagent's and the parent is known. */
function selectedParent(): ThreadSelection | undefined {
  const selection = selectedThread();
  const thread = selection && threadStore.thread(selection.environmentId, selection.threadId);
  if (thread === undefined || !isSubagent(thread) || thread.parentId === null) return undefined;
  const parent = threadStore.thread(thread.environmentId, thread.parentId);
  return parent && { environmentId: parent.environmentId, threadId: parent.id };
}

let selected: Selection | undefined;
let switching = false;
let queue = Promise.resolve();
const listeners = new Set<() => void>();
const switchEndListeners = new Set<() => void>();

/** The selected thread; undefined while a draft is selected. */
export function selectedThread(): ThreadSelection | undefined {
  return selected !== undefined && "threadId" in selected ? selected : undefined;
}

/** The selected draft of a new thread, if one is. */
export function selectedDraft(): DraftSelection | undefined {
  return isDraft(selected) ? selected : undefined;
}

/** Whether the Explorer workspace is selected. */
export function explorerSelected(): boolean {
  return isExplorer(selected);
}

/** The selected Star's id, if a Star is selected. */
export function selectedStar(): string | undefined {
  return isStar(selected) ? selected.starId : undefined;
}

/**
 * The thread or draft the selection's composer and files belong to: the
 * selected thread or draft, or the selected Star's current conversation,
 * or while it sleeps its default channel's draft, with its tags
 * (`starTarget`); undefined for the Explorer workspace, or a Star with
 * nothing to show.
 */
export function selectionTarget():
  | ThreadSelection
  | (DraftSelection & { readonly tags?: ReadonlyArray<string> })
  | undefined {
  if (!isStar(selected)) return selectedThread() ?? selectedDraft();
  const star = starById(selected.starId);
  const target = star === undefined ? undefined : starTarget(star);
  if (target === undefined) return undefined;
  return target.kind === "thread"
    ? { environmentId: target.environmentId, threadId: target.threadId }
    : {
        environmentId: target.environmentId,
        projectId: target.projectId,
        ...(target.tags === undefined ? {} : { tags: target.tags }),
      };
}

/** The Explorer workspace's open files, in their groups' order, and its active editor's file, if it has one. */
export interface ExplorerFiles {
  readonly files: ReadonlyArray<URI>;
  readonly active: URI | undefined;
}

let explorerFiles: ExplorerFiles = { files: [], active: undefined };
const explorerFilesListeners = new Set<() => void>();

/** The Explorer workspace's open files, live while it is selected, as last seen otherwise: the same object until they change. */
export const openExplorerFiles = {
  get: () => explorerFiles,
  subscribe(listener: () => void): () => void {
    explorerFilesListeners.add(listener);
    return () => explorerFilesListeners.delete(listener);
  },
};

/** Records the open files while the Explorer workspace is selected and no switch is swapping the editor part. */
function recordExplorerFiles(editors: IEditorService, storage: IStorageService): void {
  if (!isExplorer(selected) || switching) return;
  const seen = new Set<string>();
  const files = editors.editors.flatMap((editor) => {
    const resource = editor.resource;
    if (resource === undefined || seen.has(resource.toString())) return [];
    seen.add(resource.toString());
    return [resource];
  });
  const active = editors.activeEditor?.resource;
  const sameFiles =
    files.length === explorerFiles.files.length &&
    files.every((file, index) => file.toString() === explorerFiles.files[index]?.toString());
  if (sameFiles && active?.toString() === explorerFiles.active?.toString()) return;
  explorerFiles = { files, active };
  if (!sameFiles)
    storage.store(
      EXPLORER_FILES_KEY,
      JSON.stringify(files.map(String)),
      StorageScope.WORKSPACE,
      StorageTarget.MACHINE,
    );
  for (const listener of explorerFilesListeners) listener();
}

/**
 * Closes the Explorer workspace's open file `resource`, the Explorer shelf's
 * row's Close: while the workspace is selected, its tabs, through the
 * workbench's own Save, Don't Save or Cancel for a modified one; otherwise
 * the file leaves the shelf at once and its tabs close when the workspace is
 * next selected (`switchTo`), kept in storage until then. A switch away has
 * closed the modified tabs, so none waits on a question.
 */
export function closeExplorerFile(resource: URI): Promise<void> {
  return enqueue(async () => {
    const editors = await getService(IEditorService);
    if (isExplorer(selected)) return editors.closeEditors(editors.findEditors(resource));
    const storage = await getService(IStorageService);
    const key = resource.toString();
    const closing: unknown = JSON.parse(
      storage.get(EXPLORER_CLOSING_KEY, StorageScope.WORKSPACE) ?? "[]",
    );
    storage.store(
      EXPLORER_CLOSING_KEY,
      JSON.stringify([...(Array.isArray(closing) ? closing : []), key]),
      StorageScope.WORKSPACE,
      StorageTarget.MACHINE,
    );
    const files = explorerFiles.files.filter((file) => file.toString() !== key);
    explorerFiles = {
      files,
      active: explorerFiles.active?.toString() === key ? undefined : explorerFiles.active,
    };
    storage.store(
      EXPLORER_FILES_KEY,
      JSON.stringify(files.map(String)),
      StorageScope.WORKSPACE,
      StorageTarget.MACHINE,
    );
    for (const listener of explorerFilesListeners) listener();
  });
}

/**
 * Selects the Explorer workspace, the files of the environments opened under
 * no thread: its tab set as a thread's is, with no lead tab. With
 * `showExplorerTab`, the sidebar shows the Explorer tab too, which shows
 * every environment's folder above its projects while this workspace is selected
 * (`src/panel/explorer.ts`).
 */
export function selectExplorer(showExplorerTab = false): Promise<void> {
  return enqueue(async () => {
    await switchTo(EXPLORER);
    if (showExplorerTab)
      await (await getService(ICommandService)).executeCommand("workbench.view.explorer");
  });
}

/** Selects the Explorer workspace and shows the open file `resource` there, in the group that holds it. */
export function showExplorerFile(resource: URI): Promise<void> {
  return enqueue(async () => {
    await switchTo(EXPLORER);
    // A switch cancelled over a modified file leaves the selection as it was, so the file is not opened among its tabs.
    if (!explorerSelected()) return;
    await (
      await getService(IEditorService)
    ).openEditor({ resource, options: { revealIfOpened: true } });
  });
}

/** True while a switch swaps the editor part, whose editor events are transient then. */
export function isSwitchingThread(): boolean {
  return switching;
}

/**
 * Called whenever a switch stops swapping the editor part, completed or
 * cancelled (a modified file's Cancel), before a completed one's
 * `onDidSelectThread`: what waited out the switch looks again.
 */
export function onDidEndSwitch(listener: () => void): () => void {
  switchEndListeners.add(listener);
  return () => switchEndListeners.delete(listener);
}

function endSwitch(): void {
  switching = false;
  for (const listener of switchEndListeners) listener();
}

/** Called after every completed selection, the startup one included. */
export function onDidSelectThread(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Selects a thread: the editor part becomes that thread's tab set. The
 * previous thread's tabs are kept as an editor working set (the workbench's
 * own save-and-apply of the editor part, which serialises every input and
 * group and persists in workspace storage), named by environment and thread;
 * the next thread's working set is applied, or an empty part, and its thread
 * tab is opened leftmost in the first group if missing. Switches run one at a
 * time, in call order. A Star's thread, its conversation now or earlier,
 * selects the Star, whose tab shows its conversation. A side chat opens its
 * tab among its parent's (`openSideChat`).
 */
export function selectThread(environmentId: string, threadId: string): Promise<void> {
  const thread = threadStore.thread(environmentId, threadId);
  if (thread?.sideChat === true) return openSideChat(thread);
  const star = thread === undefined ? undefined : starOfThread(thread);
  if (star !== undefined) return selectStar(star.id);
  return enqueue(() => switchTo({ environmentId, threadId }));
}

/**
 * A side chat as a closable tab among its parent's, active (`pult/decisions`,
 * `side-chats`): where no open tab shows the parent (the selection's lead
 * tab, or a Star's child's tab), the parent is selected first, as
 * `selectThread` selects it, a Star's conversation selecting the Star; a
 * switch cancelled over a modified file opens nothing. A parent the store
 * does not hold is told, and nothing is selected.
 */
async function openSideChat(sideChat: ShellThread): Promise<void> {
  const parent =
    sideChat.parentId === null
      ? undefined
      : threadStore.thread(sideChat.environmentId, sideChat.parentId);
  if (parent === undefined)
    return void (await getService(INotificationService)).info(
      "This side chat's thread is not loaded.",
    );
  const editors = await getService(IEditorService);
  const shown = () =>
    holdsThread(parent.environmentId, parent.id) ||
    threadTabs(editors, parent.environmentId, parent.id).length > 0;
  if (!shown()) await selectThread(parent.environmentId, parent.id);
  return enqueue(async () => {
    if (!shown()) return;
    const instantiation = await getService(IInstantiationService);
    await editors.openEditor(
      instantiation.createInstance(StarThreadInput, sideChat.environmentId, sideChat.id, null),
      { pinned: true },
    );
  });
}

/** The thread's open closable tabs (`StarThreadInput` with no slug): a Star's child's, or a side chat's. */
function threadTabs(
  editors: IEditorService,
  environmentId: string,
  threadId: string,
): StarThreadInput[] {
  return editors.editors.filter(
    (editor): editor is StarThreadInput =>
      editor instanceof StarThreadInput &&
      editor.slug === null &&
      editor.environmentId === environmentId &&
      editor.threadId === threadId,
  );
}

/**
 * The thread shown, as a side chat's Add to chat shows its parent: its
 * closable tab where one is open (a Star's child's), else the thread
 * selected, its lead tab active.
 */
export async function showThreadTab(environmentId: string, threadId: string): Promise<void> {
  const editors = await getService(IEditorService);
  const [tab] = threadTabs(editors, environmentId, threadId);
  if (tab === undefined) return selectThread(environmentId, threadId);
  await editors.openEditor(tab);
}

/** Closes the side chat's tabs, a settled side chat's, which has left Pult. */
export async function closeSideChatTab(environmentId: string, threadId: string): Promise<void> {
  const groups = await getService(IEditorGroupsService);
  for (const group of groups.groups) {
    const closing = group.editors.filter(
      (editor) =>
        editor instanceof StarThreadInput &&
        editor.slug === null &&
        editor.environmentId === environmentId &&
        editor.threadId === threadId,
    );
    if (closing.length > 0) await group.closeEditors(closing);
  }
}

/** Whether `selectThread` would select what is selected already: the thread itself, or the selected Star, its thread's; for a side chat, its parent's. */
export function holdsThread(environmentId: string, threadId: string): boolean {
  const thread = threadStore.thread(environmentId, threadId);
  if (thread?.sideChat === true && thread.parentId !== null)
    return holdsThread(environmentId, thread.parentId);
  const star = thread === undefined ? undefined : starOfThread(thread);
  if (star !== undefined) return isStar(selected) && selected.starId === star.id;
  const current = selectedThread();
  return current?.environmentId === environmentId && current.threadId === threadId;
}

/**
 * Selects a Star as a thread is selected: its own tab set, one across the
 * threads of its conversation, led by its tab (`StarInput`), whose pane
 * shows its current conversation or its draft (`src/stars/tab.tsx`).
 */
export function selectStar(starId: string): Promise<void> {
  return enqueue(() => switchTo({ starId }));
}

/**
 * Show Star turned off while a Star is selected moves the selection on, as
 * settling the selected thread does (`park.ts`): to the first pinned or
 * active card, the Star's square being above them all, else a new thread
 * (`pult-shell.newThread`, a pick of the projects), else, the pick
 * dismissed or no project to pick, the Explorer workspace. The switch
 * closes the Star's tab and keeps its working set, so selecting the Star
 * again, shown or through Open Star, brings its files back.
 */
async function leaveHiddenStar(): Promise<void> {
  if (starEnabled.get() || !isStar(selected)) return;
  const keyed = threadStore.get().threads.map((thread) => ({
    id: scopedKey(thread.environmentId, thread.id),
    shelf: thread.shelf,
    thread,
  }));
  const next = nextAfterParking(keyed, "", new Set());
  const thread = keyed.find((each) => each.id === next)?.thread;
  if (thread !== undefined) return selectThread(thread.environmentId, thread.id);
  await (await getService(ICommandService)).executeCommand("pult-shell.newThread");
  if (isStar(selected)) await selectExplorer();
}

/**
 * Opens the Pult settings page (`src/settings/`) as a tab of the selected
 * thread's or draft's tab set, in the active group, pinned, and active; a
 * page open in any group is shown instead. Settings is no selection of its
 * own: the tab goes with the thread's working set and closes like any tab
 * (`pult/decisions`, `settings-selection`). Queued behind any switch in
 * flight, which swaps the editor part.
 */
function showSettings(): Promise<void> {
  return enqueue(async () => {
    const groups = await getService(IEditorGroupsService);
    const instantiation = await getService(IInstantiationService);
    const holding = groups
      .getGroups(GroupsOrder.MOST_RECENTLY_ACTIVE)
      .find((group) => group.editors.some(isSettingsTab));
    const group = holding ?? groups.activeGroup;
    const page = group.editors.find(isSettingsTab) ?? instantiation.createInstance(SettingsInput);
    await group.openEditor(page, { pinned: true });
  });
}

function isSettingsTab(editor: unknown): editor is SettingsInput {
  return editor instanceof SettingsInput;
}

/**
 * Selects a server's draft of a new thread (`draft`) as a thread is
 * selected: its own tab set, led by the draft's tab (`DraftInput`), whose
 * pane mounts upstream's composer on it; the draft's tabs are kept as a
 * working set like a thread's. Without `draft`, New Thread in the project
 * (`newThread`).
 */
export function selectDraft(
  environmentId: string,
  projectId: string,
  draft?: string,
): Promise<void> {
  if (draft === undefined) return newThread(environmentId, projectId);
  const own = selectedDraft();
  // The project's own draft became this one (`adoptDraft`): its tab becomes the draft's in place.
  if (
    own?.draft === undefined &&
    own?.environmentId === environmentId &&
    own.projectId === projectId
  )
    return replaceDraft(own, { environmentId, projectId, draft });
  return enqueue(() => switchTo({ environmentId, projectId, draft }));
}

/**
 * New Thread in the project (`pult/decisions`, `new-thread-draft`): a
 * Star's project's draft is the Star's, which is selected instead; else the
 * project's newest server draft that holds no text, or a new one, the
 * project's own draft that upstream's handler makes in the pane and the view
 * makes a server's (`adoptDraft`). Refused with a notice where the
 * environment's server keeps no drafts (a stock T3 Code server, an older
 * Pult's, a plugin that failed), Anton's ruling on `server-compatibility`.
 */
async function newThread(environmentId: string, projectId: string): Promise<void> {
  const star = starOfProject(environmentId, projectId);
  if (star !== undefined) return selectStar(star.id);
  const keeps = keepsDrafts(environmentId);
  if (keeps !== true) {
    const environment = threadStore.distinguishing(environmentId);
    const its = environment === undefined ? "this environment's" : `${environment}'s`;
    (await getService(INotificationService)).info(
      keeps === undefined
        ? `Pult is still reading what ${its} server offers: try New Thread again in a moment.`
        : `New Thread needs a Pult server, which keeps drafts of new threads: ${its} server keeps none.`,
    );
    return;
  }
  const empty = (await import("../../view/drafts.ts")).emptyServerDraft(environmentId, projectId);
  return empty === null
    ? enqueue(() => switchTo({ environmentId, projectId }))
    : selectDraft(environmentId, projectId, empty);
}

/**
 * The selected draft `promoted` became the thread `next` on the server, in
 * the environment its composer created it on, or the project's own draft
 * became the server's draft `next` (`adoptDraft`): `next` is selected in its
 * place, with the draft's tabs as they are, its tab replaced by `next`'s in
 * the same pane, which keeps the view mounted (`pane.tsx`); the draft's
 * selection and working set are gone, and its places are `next`'s. A draft
 * no longer selected changes nothing.
 */
function replaceDraft(
  promoted: DraftSelection,
  next: ThreadSelection | DraftSelection,
): Promise<void> {
  // Back after a new thread's first message returns to the thread, not to a fresh draft, whether or not the draft is still selected.
  places.rewrite((place) =>
    workingSetName(place.selection) === workingSetName(promoted)
      ? { ...place, selection: next }
      : place,
  );
  return enqueue(async () => {
    const draft = selectedDraft();
    if (
      draft?.projectId !== promoted.projectId ||
      draft.environmentId !== promoted.environmentId ||
      draft.draft !== promoted.draft
    )
      return;
    const groups = await getService(IEditorGroupsService);
    const storage = await getService(IStorageService);
    const instantiation = await getService(IInstantiationService);
    switching = true;
    try {
      deleteWorkingSet(groups, draft);
      for (const group of groups.getGroups(GroupsOrder.GRID_APPEARANCE)) {
        const tab = group.editors.find((editor) => editor instanceof DraftInput);
        if (tab === undefined) continue;
        await group.replaceEditors([
          {
            editor: tab,
            replacement: isDraft(next)
              ? instantiation.createInstance(
                  DraftInput,
                  next.environmentId,
                  next.projectId,
                  next.draft,
                )
              : instantiation.createInstance(ThreadInput, next.environmentId, next.threadId),
          },
        ]);
      }
      selected = next;
      storage.store(
        STORAGE_KEY,
        JSON.stringify(next),
        StorageScope.WORKSPACE,
        StorageTarget.MACHINE,
      );
    } finally {
      endSwitch();
      void storage.flush();
    }
    for (const listener of listeners) listener();
  });
}

function deleteWorkingSet(groups: IEditorGroupsService, selection: Selection): void {
  for (const set of groups.getWorkingSets()) {
    if (set.name === workingSetName(selection)) groups.deleteWorkingSet(set);
  }
}

function enqueue(run: () => Promise<void>): Promise<void> {
  const next = queue.then(run);
  queue = next.catch(() => undefined);
  return next;
}

async function switchTo(selection: Selection): Promise<void> {
  // A server's draft in the project its server names, wherever it moved since the selection was made.
  const next =
    isDraft(selection) && selection.draft !== undefined
      ? {
          ...selection,
          projectId:
            serverDraft(selection.environmentId, selection.draft)?.projectId ?? selection.projectId,
        }
      : selection;
  const groups = await getService(IEditorGroupsService);
  const storage = await getService(IStorageService);
  const instantiation = await getService(IInstantiationService);

  switching = true;
  try {
    // With nothing selected yet, the open editors become the new selection's tabs.
    if (selected !== undefined && workingSetName(selected) !== workingSetName(next)) {
      deleteWorkingSet(groups, selected);
      groups.saveWorkingSet(workingSetName(selected));
      if (!(await closeModifiedTabs())) return;
      const saved = groups.getWorkingSets().find((set) => set.name === workingSetName(next));
      await groups.applyWorkingSet(saved ?? "empty", { preserveFocus: true });
    }
    selected = next;
    storage.store(STORAGE_KEY, JSON.stringify(next), StorageScope.WORKSPACE, StorageTarget.MACHINE);
    await showLeadTab(next);
    if (isExplorer(next)) await closeClosedExplorerFiles();
  } finally {
    endSwitch();
    // The selection is stored at once, the editor part's state only when the workbench saves its state (at intervals, and at
    // shutdown, which a page's reload does not wait for): saved now, completed or cancelled, a reload restores the tabs of the
    // selection it restores. The changes outside a switch save themselves (`flushSoon`).
    void storage.flush();
  }
  for (const listener of listeners) listener();

  /**
   * Closes the tabs of modified files, each through the workbench's own Save,
   * Don't Save or Cancel: the working set's apply keeps every tab that would
   * ask, and they would follow the switch into the next selection. False
   * when one is cancelled, which cancels the switch; the working set saved
   * just before still holds the tabs, so the selection's own come back
   * when it is selected again.
   */
  async function closeModifiedTabs(): Promise<boolean> {
    for (const group of groups.getGroups(GroupsOrder.GRID_APPEARANCE)) {
      const modified = group.editors.filter((editor) => editor.isDirty());
      if (modified.length > 0 && !(await group.closeEditors(modified))) return false;
    }
    return true;
  }

  /**
   * The thread's, draft's or Star's tab, leftmost in its group (the first, for a new one) and active, whichever tab the working set last had
   * active, so a card's click shows the thread; other selections' tabs leave, all of them for the Explorer workspace.
   */
  async function showLeadTab(lead: Selection): Promise<void> {
    if (isExplorer(lead)) return closeLeadTabs(() => true);
    const isOwn = (editor: LeadTab) =>
      isStar(lead)
        ? editor instanceof StarInput && editor.starId === lead.starId
        : !(editor instanceof StarInput) &&
          editor.environmentId === lead.environmentId &&
          (isDraft(lead)
            ? editor instanceof DraftInput &&
              editor.projectId === lead.projectId &&
              editor.draft === lead.draft
            : editor instanceof ThreadInput && editor.threadId === lead.threadId);
    await closeLeadTabs((editor) => !isOwn(editor));
    const ordered = groups.getGroups(GroupsOrder.GRID_APPEARANCE);
    const holding = ordered.find((group) => group.editors.some(isLeadTab));
    const group = holding ?? ordered[0] ?? groups.activeGroup;
    const tab =
      group.editors.find(isLeadTab) ??
      (isStar(lead)
        ? instantiation.createInstance(StarInput, lead.starId)
        : isDraft(lead)
          ? instantiation.createInstance(DraftInput, lead.environmentId, lead.projectId, lead.draft)
          : instantiation.createInstance(ThreadInput, lead.environmentId, lead.threadId));
    await group.openEditor(tab, {
      pinned: true,
      index: 0,
      preserveFocus: true,
      activation: EditorActivation.ACTIVATE,
    });
    keepThreadTabsFirst(groups.getGroups(GroupsOrder.GRID_APPEARANCE));
  }

  /** The tabs of the files the Explorer shelf closed while another selection showed (`closeExplorerFile`). */
  async function closeClosedExplorerFiles(): Promise<void> {
    const closing: unknown = JSON.parse(
      storage.get(EXPLORER_CLOSING_KEY, StorageScope.WORKSPACE) ?? "[]",
    );
    if (!Array.isArray(closing) || closing.length === 0) return;
    const editors = await getService(IEditorService);
    await editors.closeEditors(
      closing
        .filter((file) => typeof file === "string")
        .flatMap((file) => editors.findEditors(URI.parse(file))),
    );
    storage.remove(EXPLORER_CLOSING_KEY, StorageScope.WORKSPACE);
  }

  async function closeLeadTabs(stale: (editor: LeadTab) => boolean): Promise<void> {
    for (const group of groups.getGroups(GroupsOrder.GRID_APPEARANCE)) {
      const closing = group.editors.filter((editor) => isLeadTab(editor) && stale(editor));
      if (closing.length > 0) await group.closeEditors(closing, { force: true });
    }
  }
}

function workingSetName(selection: Selection): string {
  if (isExplorer(selection)) return "pult.explorer";
  if (isStar(selection)) return `pult.star/${selection.starId}`;
  // A server's draft's set is its own in whichever project it moves to.
  if (isDraft(selection))
    return selection.draft === undefined
      ? `pult.draft/${selection.environmentId}/${selection.projectId}`
      : `pult.server-draft/${selection.environmentId}/${selection.draft}`;
  return `pult.thread/${selection.environmentId}/${selection.threadId}`;
}

/**
 * Where the user was: a selection as `switchTo` resolved it (a Star's thread
 * is the Star) and its active tab there, the selection's own tab (`"lead"`),
 * another tab's input, found again after its tab set's swap by `matches`, or
 * none, an Explorer workspace with nothing open.
 */
interface Place {
  readonly selection: Selection;
  readonly tab: "lead" | EditorInput | undefined;
}

/** Go Back's and Go Forward's history (`navigation.ts`, `pult/decisions`, `back-and-forward`). */
const places = new PlaceHistory<Place>(
  (left, right) =>
    workingSetName(left.selection) === workingSetName(right.selection) &&
    // A tab set with nothing open is one place with the first tab opened in it.
    (left.tab === undefined ||
      right.tab === undefined ||
      left.tab === right.tab ||
      (typeof left.tab === "object" &&
        typeof right.tab === "object" &&
        left.tab.matches(right.tab))),
);
/** True while Go Back or Go Forward lands, whose switch and activation record nothing. */
let navigating = false;

/** Records the selection and its active tab, while no switch swaps the editor part and no navigation lands. */
function recordPlace(editors: IEditorService): void {
  if (selected === undefined || switching || navigating) return;
  const active = editors.activeEditor ?? undefined;
  const tab = active === undefined ? undefined : isLeadTab(active) ? "lead" : active;
  places.push({ selection: selected, tab });
}

/**
 * Whether a place's selection still is one: a thread the store knows and has
 * not settled (a deleted or settled one is skipped, and comes back once the
 * store knows it again unsettled), a draft whose project the store knows, a
 * Star that `starById` knows while Show Star is on (`leaveHiddenStar`'s
 * rule), the Explorer workspace always.
 */
function isUsablePlace({ selection }: Place): boolean {
  if (isExplorer(selection)) return true;
  if (isStar(selection)) return starEnabled.get() && starById(selection.starId) !== undefined;
  if (isDraft(selection))
    return (
      threadStore.project(selection.environmentId, selection.projectId) !== undefined &&
      (selection.draft === undefined ||
        serverDraft(selection.environmentId, selection.draft) !== undefined)
    );
  if ("threadId" in selection) {
    const thread = threadStore.thread(selection.environmentId, selection.threadId);
    return thread !== undefined && !thread.settled;
  }
  return unreachable(selection);
}

function unreachable(value: never): never {
  throw new Error(`unreachable: ${JSON.stringify(value)}`);
}

/**
 * One step of Go Back or Go Forward: within the active editor while the
 * stock history can step there (`workbench.editor.navigationScope` is held
 * at `editor`, `src/mode.ts`), so a file's cursor steps come first; else to
 * the nearest usable place of Pult's own history, queued like a switch. A
 * switch cancelled over a modified file moves nothing; a file's tab closed
 * since is opened again by its resource, and a tab of another kind closed
 * since leaves the selection showing its own tab.
 */
async function navigate(way: "back" | "forward"): Promise<void> {
  const [contextKeys, history, groups, editors] = await Promise.all([
    getService(IContextKeyService),
    getService(IHistoryService),
    getService(IEditorGroupsService),
    getService(IEditorService),
  ]);
  // Queued whole, so the stock history is asked once a switch or a step before it has landed.
  return enqueue(async () => {
    const stock = way === "back" ? "canNavigateBack" : "canNavigateForward";
    if (contextKeys.getContextKeyValue(stock) === true)
      return way === "back" ? history.goBack() : history.goForward();
    const index = way === "back" ? places.back(isUsablePlace) : places.forward(isUsablePlace);
    if (index === undefined) return;
    const { selection, tab } = places.at(index);
    const here = () =>
      selected !== undefined && workingSetName(selected) === workingSetName(selection);
    let landed = false;
    navigating = true;
    try {
      // The selection's own tab is shown by the switch, which opens it again if it was closed.
      if (tab === "lead" || !here()) await switchTo(selection);
      if (!here()) return;
      if (typeof tab === "object" && !(await showTab(tab, selection))) return;
      places.commit(index);
      landed = true;
    } finally {
      navigating = false;
      // A step that landed nowhere (a switch cancelled, an open superseded by a tab the user clicked) leaves where the user is a place of its own.
      if (!landed) recordPlace(editors);
    }
  });

  /** Shows `tab`, or a closed file's tab opened again, or for a tab of another kind closed since the selection's own tab; false when the open was superseded. */
  async function showTab(tab: EditorInput, selection: Selection): Promise<boolean> {
    for (const group of groups.getGroups(GroupsOrder.MOST_RECENTLY_ACTIVE)) {
      const open = group.editors.find((editor) => editor.matches(tab));
      if (open !== undefined) return (await group.openEditor(open)) !== undefined;
    }
    const file = tab.resource === undefined ? undefined : tab.toUntyped();
    if (file !== undefined) return (await editors.openEditor(file)) !== undefined;
    if (!isExplorer(selection)) await switchTo(selection);
    return true;
  }
}

/**
 * The mouse's back and forward buttons, 3 and 4, run Go Back and Go Forward,
 * as the stock listener runs the history service, which Pult holds off
 * (`workbench.editor.mouseBackForwardToNavigate`, `src/mode.ts`).
 */
function listenToMouseButtons(container: HTMLElement): void {
  const onButton = (event: MouseEvent, down: boolean) => {
    if (event.button !== 3 && event.button !== 4) return;
    event.preventDefault();
    event.stopPropagation();
    if (down) void navigate(event.button === 3 ? "back" : "forward");
  };
  container.addEventListener("mousedown", (event) => onButton(event, true));
  container.addEventListener("mouseup", (event) => onButton(event, false));
}

/**
 * Moves a thread's or draft's tab back to the left edge of its group. Not
 * sticky: a sticky tab offers an unpin button, and a dragged editor can still
 * land before it, so the shell puts it back after every change instead.
 */
function keepThreadTabsFirst(groups: ReadonlyArray<IEditorGroup>): void {
  for (const group of groups) {
    const tab = group.editors.find(isLeadTab);
    if (tab !== undefined && group.getIndexOfEditor(tab) !== 0) {
      group.moveEditor(tab, group, { index: 0 });
    }
  }
}

/** The editor part's changes that change the tab set a reload restores; a label, a dirty mark or a selection does not. */
const TAB_SET_CHANGES = new Set([
  GroupModelChangeKind.EDITOR_OPEN,
  GroupModelChangeKind.EDITOR_CLOSE,
  GroupModelChangeKind.EDITOR_MOVE,
  GroupModelChangeKind.EDITOR_ACTIVE,
  GroupModelChangeKind.EDITOR_PIN,
  GroupModelChangeKind.EDITOR_STICKY,
]);

let flushQueued = false;

/**
 * Saves the workbench's state once the current burst of changes is done. The
 * workbench saves it every few seconds and on shutdown, but a reload does not
 * wait for the shutdown's write to IndexedDB, so a tab opened just before a
 * reload was gone after it (`pult/tasks/reload-loses-new-tabs.task`).
 */
function flushSoon(storage: IStorageService): void {
  if (flushQueued) return;
  flushQueued = true;
  queueMicrotask(() => {
    flushQueued = false;
    void storage.flush();
  });
}

/**
 * Reads the selection saved before a reload; the editor part restores its own
 * state, which is the selected thread's tabs, so nothing is applied. Then
 * keeps the thread tab leftmost as editors move, after each change has settled:
 * the event fires inside a group's move, before its tab strip has caught up,
 * and a second move from there scrambles the strip's labels. Saves the
 * workbench's state as the tab set changes (`flushSoon`). Started once the
 * workbench is up.
 */
export async function restoreThreadSelection(): Promise<void> {
  const storage = await getService(IStorageService);
  const saved = storage.get(STORAGE_KEY, StorageScope.WORKSPACE);
  const parsed: unknown = saved === undefined ? undefined : JSON.parse(saved);
  // A page that last had Settings selected, when that was a selection, starts with none.
  if (typeof parsed === "object" && parsed !== null) selected = parsed as Selection;
  storage.remove(RETIRED_BEFORE_SETTINGS_KEY, StorageScope.WORKSPACE);
  const groups = await getService(IEditorGroupsService);
  for (const set of groups.getWorkingSets())
    if (set.name === RETIRED_SETTINGS_WORKING_SET) groups.deleteWorkingSet(set);
  const editors = await getService(IEditorService);
  const files: unknown = JSON.parse(
    storage.get(EXPLORER_FILES_KEY, StorageScope.WORKSPACE) ?? "[]",
  );
  if (Array.isArray(files))
    explorerFiles = {
      files: files.filter((file) => typeof file === "string").map((file) => URI.parse(file)),
      active: undefined,
    };
  editors.onDidEditorsChange(({ event }) => {
    if (!switching) queueMicrotask(() => keepThreadTabsFirst(groups.groups));
    if (!switching && TAB_SET_CHANGES.has(event.kind)) flushSoon(storage);
    recordExplorerFiles(editors, storage);
  });
  editors.onDidActiveEditorChange(() => recordExplorerFiles(editors, storage));
  onDidSelectThread(() => recordExplorerFiles(editors, storage));
  editors.onDidActiveEditorChange(() => recordPlace(editors));
  onDidSelectThread(() => recordPlace(editors));
  listenToMouseButtons((await getService(IWorkbenchLayoutService)).mainContainer);
  for (const listener of listeners) listener();
  // Whether the selection is a subagent's: on each switch, and as the store learns of the thread and its parent.
  const subagentKey = SubagentSelectedContext.bindTo(await getService(IContextKeyService));
  const updateSubagentKey = () => subagentKey.set(selectedParent() !== undefined);
  onDidSelectThread(updateSubagentKey);
  threadStore.subscribe(updateSubagentKey);
  updateSubagentKey();
  // A Star hidden while selected.
  starEnabled.subscribe(() => void leaveHiddenStar());
}

/**
 * `pult-shell.selectThread [environmentId] [threadId]`, the palette's "Pult:
 * Open Thread…": a thread id alone is the first thread the store lists with
 * it; with no id, a quick pick of every environment's threads in the cards'
 * order, subagents and Stars' threads left out, then the unsettled side
 * chats, each `side chat of <parent>`, each one's environment named while the
 * page holds several. A side chat opens its tab (`openSideChat`). `pult-shell.selectStar [starId]`, the
 * palette's "Pult: Open Star", the page's Star, picked while it holds
 * several. `pult-shell.selectSettings`, the palette's "Pult: Show
 * Settings", on Cmd+, over the workbench's own binding, opens the Pult
 * settings page among the thread's tabs; the left panel's Pult menu, and
 * VS Code mode's tray gear, run it
 * too (`src/panel/rows.tsx`). `pult-shell.newThread`, a project's draft;
 * a draft's promotion selects its thread.
 */
export function registerSelectThreadCommand(): void {
  onDidPromoteDraft((draft, thread) => void replaceDraft(draft, thread));
  registerNewThreadCommand();
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: "pult-shell.selectThread",
          title: { value: "Open Thread…", original: "Open Thread…" },
          category: { value: "Pult", original: "Pult" },
          f1: true,
        });
      }

      async run(accessor: ServicesAccessor, first?: unknown, second?: unknown): Promise<void> {
        if (typeof first === "string" && typeof second === "string")
          return selectThread(first, second);
        if (typeof first === "string") {
          const environmentId = threadStore.environmentOfThread(first);
          if (environmentId === undefined) throw new Error(`Pult knows no thread ${first}.`);
          return selectThread(environmentId, first);
        }
        // Services are read before any await; the accessor is only valid synchronously.
        const quickInput = accessor.get(IQuickInputService);
        const { threads } = threadStore.get();
        const current = selectedThread();
        // The store lists the shelves in the cards' order, pinned and active first; a subagent has none, a thread a Star launched none while off the Inbox.
        const item = (thread: ShellThread, place: string) => ({
          thread,
          label: thread.title,
          description: [thread.projectName, threadStore.distinguishing(thread.environmentId), place]
            .filter((part) => part !== undefined)
            .join(" · "),
        });
        const items = [
          ...threads.flatMap((thread) =>
            thread.shelf === null && !thread.offInbox
              ? []
              : [
                  item(
                    thread,
                    thread.shelf === null ? "Off the Inbox" : SHELF_LABELS[thread.shelf],
                  ),
                ],
          ),
          // Then the unsettled side chats, which have no card.
          ...threads.flatMap((thread) => {
            if (!thread.sideChat || thread.settled) return [];
            const parent =
              thread.parentId === null
                ? undefined
                : threadStore.thread(thread.environmentId, thread.parentId);
            return [item(thread, `side chat of ${parent?.title ?? "a thread not loaded"}`)];
          }),
        ];
        const picked = await quickInput.pick(items, {
          placeHolder: "Open a thread",
          matchOnDescription: true,
          activeItem: items.find(
            ({ thread }) =>
              thread.id === current?.threadId && thread.environmentId === current.environmentId,
          ),
        });
        if (picked !== undefined) await selectThread(picked.thread.environmentId, picked.thread.id);
      }
    },
  );
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: "pult-shell.selectStar",
          title: { value: "Open Star", original: "Open Star" },
          category: { value: "Pult", original: "Pult" },
          f1: true,
          precondition: HasStarContext,
        });
      }

      async run(accessor: ServicesAccessor, starId?: unknown): Promise<void> {
        const star = await pickStar(accessor.get(IQuickInputService), starId, "Open a Star");
        if (star !== undefined) await selectStar(star.id);
      }
    },
  );
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: "pult-shell.selectExplorer",
          title: { value: "Open Explorer Workspace", original: "Open Explorer Workspace" },
          category: { value: "Pult", original: "Pult" },
          f1: true,
        });
      }

      run(_accessor: ServicesAccessor, resource?: unknown): Promise<void> {
        return typeof resource === "string"
          ? showExplorerFile(URI.parse(resource))
          : selectExplorer();
      }
    },
  );
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: "pult-shell.exploreFiles",
          title: { value: "Explore Files", original: "Explore Files" },
          category: { value: "Pult", original: "Pult" },
          f1: true,
        });
      }

      run(): Promise<void> {
        return selectExplorer(true);
      }
    },
  );
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: "pult-shell.selectParentThread",
          title: { value: "Back to Parent Thread", original: "Back to Parent Thread" },
          category: { value: "Pult", original: "Pult" },
          icon: Codicon.arrowUp,
          f1: true,
          precondition: SubagentSelectedContext,
          // In the thread tab's title, left of Split Editor, while a subagent's thread tab is the active one.
          menu: {
            id: MenuId.EditorTitle,
            when: ContextKeyExpr.and(
              SubagentSelectedContext,
              ContextKeyExpr.equals("activeEditor", "pult.shell.threadPane"),
            ),
            group: "navigation",
            order: -100,
          },
        });
      }

      async run(): Promise<void> {
        const parent = selectedParent();
        if (parent !== undefined) await selectThread(parent.environmentId, parent.threadId);
      }
    },
  );
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: "pult-shell.selectSettings",
          title: { value: "Show Settings", original: "Show Settings" },
          category: { value: "Pult", original: "Pult" },
          f1: true,
          keybinding: {
            primary: KeyMod.CtrlCmd | KeyCode.Comma,
            weight: KeybindingWeight.WorkbenchContrib + 1,
          },
        });
      }

      run(): Promise<void> {
        return showSettings();
      }
    },
  );
  registerNavigateCommands();
}

/**
 * `pult-shell.navigateBack` and `pult-shell.navigateForward`, the palette's
 * "Pult: Go Back" and "Pult: Go Forward" (`navigate`), on the stock Go Back's
 * and Go Forward's keys of each platform, the keyboards' Browser Back and
 * Forward among them, bound over the stock ones with no `when`, as Cmd+N is.
 */
function registerNavigateCommands(): void {
  for (const way of ["back", "forward"] as const) {
    const back = way === "back";
    registerAction2(
      class extends Action2 {
        constructor() {
          super({
            id: back ? "pult-shell.navigateBack" : "pult-shell.navigateForward",
            title: back
              ? { value: "Go Back", original: "Go Back" }
              : { value: "Go Forward", original: "Go Forward" },
            category: { value: "Pult", original: "Pult" },
            f1: true,
            keybinding: {
              weight: KeybindingWeight.WorkbenchContrib + 1,
              primary: back ? KeyMod.Alt | KeyCode.LeftArrow : KeyMod.Alt | KeyCode.RightArrow,
              secondary: [back ? KeyCode.BrowserBack : KeyCode.BrowserForward],
              mac: {
                primary: back
                  ? KeyMod.WinCtrl | KeyCode.Minus
                  : KeyMod.WinCtrl | KeyMod.Shift | KeyCode.Minus,
                secondary: [back ? KeyCode.BrowserBack : KeyCode.BrowserForward],
              },
              linux: {
                primary: back
                  ? KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.Minus
                  : KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.Minus,
                secondary: [back ? KeyCode.BrowserBack : KeyCode.BrowserForward],
              },
            },
          });
        }

        run(): Promise<void> {
          return navigate(way);
        }
      },
    );
  }
}

/**
 * `pult-shell.newThread [environmentId] [projectId] [draft]`, the palette's "Pult:
 * New Thread" on Cmd+N: with a project, New Thread there (`newThread`; a project id
 * alone is the first project the store lists with it), or with a server's
 * draft's id, that draft (the view's, once it became one or moved); without, picks one of
 * every environment's projects first in the shell's quick input, the
 * selected thread's or draft's project first, then by name, each one's
 * environment named while the page holds several; one project needs no pick. The Pult tab's title
 * (`src/panel/view.tsx`) runs it too. Cmd+N is bound over the workbench's New
 * Untitled File, as upstream binds `chat.new`, so the palette shows the key.
 */
function registerNewThreadCommand(): void {
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: "pult-shell.newThread",
          title: { value: "New Thread", original: "New Thread" },
          category: { value: "Pult", original: "Pult" },
          f1: true,
          keybinding: {
            primary: KeyMod.CtrlCmd | KeyCode.KeyN,
            weight: KeybindingWeight.WorkbenchContrib + 1,
          },
        });
      }

      async run(
        accessor: ServicesAccessor,
        first?: unknown,
        second?: unknown,
        third?: unknown,
      ): Promise<void> {
        if (typeof first === "string" && typeof second === "string")
          return selectDraft(first, second, typeof third === "string" ? third : undefined);
        // Services are read before any await; the accessor is only valid synchronously.
        const quickInput = accessor.get(IQuickInputService);
        const notifications = accessor.get(INotificationService);
        const { environments, projects } = threadStore.get();
        if (typeof first === "string") {
          const project = projects.find((candidate) => candidate.id === first);
          if (project === undefined) throw new Error(`Pult knows no project ${first}.`);
          return selectDraft(project.environmentId, project.id);
        }
        if (environments.length === 0)
          return notifications.info("Pult is not connected to an environment.");
        const selection = selectedThread();
        const thread = selection && threadStore.thread(selection.environmentId, selection.threadId);
        const current =
          selectedDraft() ??
          (thread && { environmentId: thread.environmentId, projectId: thread.projectId });
        const isCurrent = (project: ShellProject) =>
          Number(
            project.id === current?.projectId && project.environmentId === current.environmentId,
          );
        // A Star's project is no project of the user's (`src/stars/`).
        const sorted = projects
          .filter((project) => !isHiddenProject(project.environmentId, project.id))
          .toSorted(
            (left, right) =>
              isCurrent(right) - isCurrent(left) || left.name.localeCompare(right.name),
          );
        if (sorted.length === 0)
          return notifications.info("No connected environment has projects.");
        const chosen =
          sorted.length === 1
            ? sorted[0]
            : (
                await quickInput.pick(
                  sorted.map((project) => ({
                    project,
                    label: project.name,
                    description: [
                      threadStore.distinguishing(project.environmentId),
                      project.root ?? undefined,
                    ]
                      .filter((part) => part !== undefined)
                      .join(" · "),
                  })),
                  { placeHolder: "New thread in project", matchOnDescription: true },
                )
              )?.project;
        if (chosen !== undefined) await selectDraft(chosen.environmentId, chosen.id);
      }
    },
  );
}
