import {
  getService,
  ICommandService,
  IEditorService,
  INotificationService,
  IQuickInputService,
  IWorkspaceEditingService,
  type ServicesAccessor,
} from "@codingame/monaco-vscode-api";
import { KeyCode, KeyMod } from "@codingame/monaco-vscode-api/vscode/vs/base/common/keyCodes";
import type { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import {
  Action2,
  registerAction2,
} from "@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions";
import { KeybindingWeight } from "@codingame/monaco-vscode-api/vscode/vs/platform/keybinding/common/keybindingsRegistry";
import type {
  IQuickPickItem,
  IQuickPickSeparator,
} from "@codingame/monaco-vscode-api/vscode/vs/platform/quickinput/common/quickInput";
import { DEFAULT_EDITOR_ASSOCIATION } from "@codingame/monaco-vscode-api/vscode/vs/workbench/common/editor";
import { buildProjectCreateCommand } from "@t3tools/client-runtime/operations/projects";
import { request } from "@t3tools/client-runtime/rpc";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import {
  connection,
  ConnectedContext,
  environmentName,
  pickEnvironment,
} from "../connection/index.ts";
import { isHiddenProject } from "../stars/hidden.ts";
import { threadStore } from "../threads/store.ts";
import {
  baseName,
  folderShows,
  joinPath,
  parentOf,
  projectsUnder,
  toHostPath,
  toUriPath,
} from "./paths.ts";
import { type ProjectRoot, projectRoots } from "./projects.ts";
import { environmentHome, environmentServer } from "./server.ts";
import { environmentShell, knownRoots, pultFolders, pultResource } from "./workspace.ts";

const SEARCH_DELAY_MS = 150;
const ENTRY_LIMIT = 50;
const CONTENT_LIMIT = 200;

type FileItem = IQuickPickItem & { readonly resource: URI };
type MatchItem = FileItem & { readonly line: number; readonly start: number; readonly end: number };
/** A directory the searches look in, named in their results. */
type SearchRoot = { readonly uri: URI; readonly name: string };

/** Each workspace folder, or for a folder above projects each project under it, as the explorer lists only the way to them. */
function searchRoots(): Array<SearchRoot> {
  return pultFolders().flatMap((folder) => {
    const roots = projectRoots(environmentShell(folder.uri.authority));
    const under = projectsUnder(
      folder.uri.path,
      roots.map((root) => toUriPath(root.path)),
    );
    if (under.length === 0) return [folder];
    return under.map((path) => ({
      uri: folder.uri.with({ path }),
      name: roots.find((root) => toUriPath(root.path) === path)?.name ?? baseName(path),
    }));
  });
}

/**
 * "Pult: Go to File…": quick open over the server's `searchEntries` in every
 * search root, or for a typed absolute or `~/` path the file there on each
 * environment the roots name (`pult/decisions`, `files-outside-projects`).
 */
async function goToFile(accessor: ServicesAccessor): Promise<void> {
  const editors = accessor.get(IEditorService);
  await searchPick<FileItem>(
    accessor,
    { placeholder: "Search files by name, or type a path", searchEmpty: true, listPath: fileAt },
    async (query, folder) => {
      const { entries } = await environmentServer(folder.uri.authority).searchEntries({
        cwd: toHostPath(folder.uri.path),
        query: query.trim().slice(0, 256),
        limit: ENTRY_LIMIT,
        kind: "file",
      });
      return entries.map((entry) => ({
        label: baseName(entry.path),
        description: [folder.name, parentOf(entry.path)].filter((part) => part !== "").join(" · "),
        resource: folder.uri.with({ path: joinPath(folder.uri.path, entry.path) }),
        alwaysShow: true,
      }));
    },
    (item) => editors.openEditor({ resource: item.resource }),
  );
}

/**
 * "Pult: Search in Files…": the server's `searchContents` in every search
 * root, as a quick pick; the workbench's search view needs a search
 * provider for the scheme, which the server's RPCs do not make.
 */
async function searchInFiles(accessor: ServicesAccessor): Promise<void> {
  const editors = accessor.get(IEditorService);
  await searchPick<MatchItem>(
    accessor,
    { placeholder: "Search file contents", searchEmpty: false },
    async (query, folder) => {
      const { matches } = await environmentServer(folder.uri.authority).searchContents({
        cwd: toHostPath(folder.uri.path),
        query: query.slice(0, 256),
        limit: CONTENT_LIMIT,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      });
      return matches.map((match) => {
        const range = match.matchRanges[0];
        return {
          label: match.lineContent.trim(),
          description: `${match.path}:${match.lineNumber}`,
          detail: folder.name,
          resource: folder.uri.with({ path: joinPath(folder.uri.path, match.path) }),
          line: match.lineNumber,
          start: range?.start ?? 0,
          end: range?.end ?? 0,
          alwaysShow: true,
        };
      });
    },
    (item) =>
      editors.openEditor({
        resource: item.resource,
        options: {
          // In Source whatever the file's default, which may be a preview with no lines to select.
          override: DEFAULT_EDITOR_ASSOCIATION.id,
          selection: {
            startLineNumber: item.line,
            startColumn: item.start + 1,
            endLineNumber: item.line,
            endColumn: item.end + 1,
          },
        },
      }),
  );
}

/** The file at a typed host path on each environment, where the server says one is: no completion, no browsing. */
async function fileAt(
  path: string,
  environmentIds: ReadonlyArray<string>,
): Promise<Array<FileItem>> {
  const found = await Promise.allSettled(
    environmentIds.map(async (environmentId) => {
      const uriPath = path.startsWith("~/")
        ? joinPath(toUriPath(await environmentHome(environmentId)), path.slice(2))
        : toUriPath(path);
      const [entry] = (
        await connection.run(
          environmentId,
          request(WS_METHODS.filesystemGetMetadata, { paths: [toHostPath(uriPath)] }),
        )
      ).entries;
      if (entry?.kind !== "file") return [];
      const environment = connection.environment(environmentId);
      const several = connection.environments.length > 1 && environment !== undefined;
      return [
        {
          label: baseName(uriPath),
          description: [
            ...(several ? [environmentName(environment, connection.environments)] : []),
            toHostPath(uriPath.slice(0, uriPath.lastIndexOf("/")) || "/"),
          ].join(" · "),
          resource: pultResource(environmentId, uriPath),
          alwaysShow: true,
        },
      ];
    }),
  );
  // An environment that fails takes none of the others' files with it; with every one failed the pick says why.
  const listed = found.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
  const failed = found.find((result) => result.status === "rejected");
  if (listed.length === 0 && failed !== undefined) throw failed.reason;
  return listed;
}

/**
 * A quick pick that searches the search roots as the user types, dropping
 * stale answers; a typed host path goes to `listPath`, when given, with the
 * environments the roots name, in place of the search.
 */
async function searchPick<Item extends FileItem>(
  accessor: ServicesAccessor,
  options: {
    readonly placeholder: string;
    readonly searchEmpty: boolean;
    readonly listPath?: (
      path: string,
      environmentIds: ReadonlyArray<string>,
    ) => Promise<Array<Item>>;
  },
  search: (query: string, folder: SearchRoot) => Promise<Array<Item>>,
  open: (item: Item) => Promise<unknown>,
): Promise<void> {
  const folders = searchRoots();
  if (folders.length === 0) {
    accessor.get(INotificationService).info("Pult: open a project first (Pult: Open Project…).");
    return;
  }
  const pick = accessor.get(IQuickInputService).createQuickPick<Item>();
  pick.placeholder = options.placeholder;
  pick.sortByLabel = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async (query: string) => {
    const current = ++generation;
    if (query === "" && !options.searchEmpty) {
      pick.items = [];
      pick.busy = false;
      return;
    }
    pick.busy = true;
    const failures: Array<string> = [];
    const path = query.trim();
    const searches =
      options.listPath !== undefined && HOST_PATH.test(path)
        ? [options.listPath(path, [...new Set(folders.map((folder) => folder.uri.authority))])]
        : folders.map((folder) => search(query, folder));
    const results = await Promise.all(
      searches.map((searched) =>
        searched.catch((error: unknown) => {
          failures.push(error instanceof Error ? error.message : String(error));
          return [];
        }),
      ),
    );
    if (current !== generation) return;
    pick.items = results.flat();
    pick.placeholder = failures[0] ?? options.placeholder;
    pick.busy = false;
  };
  pick.onDidChangeValue((query) => {
    clearTimeout(timer);
    // Enter on a typed path never opens the previous query's file.
    if (options.listPath !== undefined && HOST_PATH.test(query.trim())) pick.items = [];
    timer = setTimeout(() => void run(query), SEARCH_DELAY_MS);
  });
  pick.onDidAccept(() => {
    const [item] = pick.selectedItems;
    if (item === undefined) return;
    pick.hide();
    void open(item);
  });
  pick.onDidHide(() => {
    clearTimeout(timer);
    pick.dispose();
  });
  pick.show();
  void run("");
}

type ProjectItem = IQuickPickItem & { readonly root?: ProjectRoot; readonly create?: string };

/** A host path typed into Open Project, which it offers to add as a project, or into Go to File, which lists the file there. */
const HOST_PATH = /^(\/|~\/|[A-Za-z]:[\\/])/;

/**
 * "Pult: Open Project…": a project of an environment, picked first while the
 * page holds several, or a worktree its unsettled threads run in, added as a workspace
 * folder, named with the environment's label too while there are several, or
 * revealed where a folder holds it already;
 * or a path typed in, added to the environment as a project first, as
 * upstream's Add Project does.
 */
async function openProject(accessor: ServicesAccessor): Promise<void> {
  // Services are read before any await; the accessor is only valid synchronously.
  const commands = accessor.get(ICommandService);
  const quickInput = accessor.get(IQuickInputService);
  const notifications = accessor.get(INotificationService);
  if (connection.environments.length === 0)
    return void commands.executeCommand("pult-shell.connect");
  const environment = await pickEnvironment(
    connection.environments,
    "Open a project of an environment",
  );
  if (environment === undefined) return;
  const environmentId = environment.environmentId;
  const label = threadStore.distinguishing(environmentId);
  const named = (name: string) => (label === undefined ? name : `${name} (${label})`);
  // A Star's folder is no project of the user's (`src/stars/hidden.ts`).
  const shell = environmentShell(environmentId);
  const shown = (projectId: string) => !isHiddenProject(environmentId, projectId);
  // The worktrees of unsettled threads alone, the ones the explorer shows (`worktreeFolders`, `src/panel/explorer.ts`): a settled one's folder would vanish on the next store change.
  const unsettled = (threadId: string) =>
    threadStore.thread(environmentId, threadId)?.settled === false;
  const roots = projectRoots({
    projects: shell.projects.filter((project) => shown(project.id)),
    threads: shell.threads.filter((thread) => shown(thread.projectId) && unsettled(thread.id)),
  });
  const listed: Array<ProjectItem | IQuickPickSeparator> = [];
  for (const root of roots) {
    if (root.worktree === null) listed.push({ type: "separator", label: root.project });
    listed.push({
      label: root.worktree === null ? `$(repo) ${root.project}` : `$(git-branch) ${root.worktree}`,
      description: root.path,
      root,
    });
  }
  const pick = quickInput.createQuickPick<ProjectItem>({ useSeparators: true });
  pick.placeholder = `Open a project of ${environment.label} as a workspace folder, or type a folder's path to add it as a project`;
  pick.matchOnDescription = true;
  pick.items = listed;
  pick.onDidChangeValue((value) => {
    const path = value.trim();
    const known = roots.some((root) => root.path === path);
    pick.items =
      HOST_PATH.test(path) && !known
        ? [{ label: `$(add) Add ${path} as a project`, create: path, alwaysShow: true }, ...listed]
        : listed;
  });
  const picked = await new Promise<ProjectItem | undefined>((resolve) => {
    pick.onDidAccept(() => {
      resolve(pick.selectedItems[0]);
      pick.hide();
    });
    pick.onDidHide(() => {
      resolve(undefined);
      pick.dispose();
    });
    pick.show();
  });
  if (picked === undefined) return;
  let folder: { uri: URI; name: string };
  if (picked.root !== undefined) {
    folder = {
      uri: pultResource(environmentId, toUriPath(picked.root.path)),
      name: named(picked.root.name),
    };
  } else if (picked.create !== undefined) {
    try {
      const project = await connection.run(
        environmentId,
        request(
          WS_METHODS.projectsMutate,
          buildProjectCreateCommand({
            commandId: CommandId.make(crypto.randomUUID()),
            projectId: ProjectId.make(crypto.randomUUID()),
            workspaceRoot: picked.create,
          }),
        ),
      );
      folder = {
        uri: pultResource(environmentId, toUriPath(project.workspaceRoot)),
        name: named(project.title),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return void notifications.error(
        `Pult could not add ${picked.create} as a project: ${message}`,
      );
    }
  } else return;
  // A folder in the workspace already, or one the explorer lists under one (the environment's folder above its projects), is shown where it is.
  if (
    pultFolders(environmentId).some((existing) =>
      folderShows(existing.uri.path, knownRoots(environmentId), folder.uri.path),
    )
  ) {
    return void commands.executeCommand("revealInExplorer", folder.uri);
  }
  await (await getService(IWorkspaceEditingService)).addFolders([folder]);
}

/**
 * The workspace's commands, in the palette under Pult; Go to File and Search
 * in Files take Cmd+P and Cmd+Shift+F, over the workbench's own, while the
 * page holds an environment.
 */
export function registerFilesCommands(): void {
  const category = { value: "Pult", original: "Pult" };
  const weight = KeybindingWeight.WorkbenchContrib + 1;
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: "pult-shell.goToFile",
          title: { value: "Go to File…", original: "Go to File…" },
          category,
          f1: true,
          precondition: ConnectedContext,
          keybinding: { primary: KeyMod.CtrlCmd | KeyCode.KeyP, when: ConnectedContext, weight },
        });
      }

      run(accessor: ServicesAccessor): Promise<void> {
        return goToFile(accessor);
      }
    },
  );
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: "pult-shell.searchInFiles",
          title: { value: "Search in Files…", original: "Search in Files…" },
          category,
          f1: true,
          precondition: ConnectedContext,
          keybinding: {
            primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyF,
            when: ConnectedContext,
            weight,
          },
        });
      }

      run(accessor: ServicesAccessor): Promise<void> {
        return searchInFiles(accessor);
      }
    },
  );
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: "pult-shell.openProject",
          title: { value: "Open Project…", original: "Open Project…" },
          category,
          f1: true,
        });
      }

      run(accessor: ServicesAccessor): Promise<void> {
        return openProject(accessor);
      }
    },
  );
}
