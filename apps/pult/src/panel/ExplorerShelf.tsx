import { getService, ICommandService } from "@codingame/monaco-vscode-api";
import { type IAction, toAction } from "@codingame/monaco-vscode-api/vscode/vs/base/common/actions";
import type { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { useRef, useSyncExternalStore } from "react";

import { PULT_SCHEME, toHostPath } from "../files/paths.ts";
import { localFileManager, REVEAL_COMMAND } from "../files/reveal.ts";
import {
  closeExplorerFile,
  explorerSelected,
  onDidSelectThread,
  openExplorerFiles,
} from "../threads/selection.ts";
import type { ShellEnvironment } from "../threads/store.ts";
import { environmentFolder, exploredEnvironment } from "./explorer.ts";
import { filesViewOptions, showTreeByHand } from "./filesShelf.tsx";
import { explorerHighlight } from "./jump.ts";
import { JumpHint } from "./JumpHint.tsx";
import { explorerEntries } from "./order.ts";
import {
  closeShelf,
  maximizeShelf,
  SHELF_ICONS,
  ShelfHeader,
  showShelfMenu,
  useReveal,
} from "./shelves.tsx";

function run(command: string, ...args: unknown[]): void {
  void getService(ICommandService).then((commands) => commands.executeCommand(command, ...args));
}

/**
 * The Files shelf (storage's `explorer`) on Opened files: the Explorer
 * workspace, files opened under no thread, under its header with no count,
 * open until closed, when its icon goes to the header's tray
 * (`TrayShelves.tsx`). While several environments are held, a row per
 * environment, opening Tree at its folder as the shelf's own maximize
 * (`pult-shell.exploreEnvironment`), its open files nested under it; each
 * file's row selects the workspace at its tab and closes it with the Close
 * its hover shows (`closeExplorerFile`); files of no held environment last
 * (`explorerEntries`). A row's right-click menu: a file's Copy Path, Copy
 * Relative Path, Reveal in the file manager (this machine's files alone,
 * `localFileManager`) and Close; an environment's Copy Path, its folder's.
 * While the workspace is selected, its active file's row is highlighted, or
 * with none listed the environment explored last, and the header while no
 * row is. The files' rows are among the jumps (`jump.ts`). Its view options
 * are Tree and Opened files (`filesViewOptions`): Maximize, or Tree, shows
 * Tree by hand, the highlighted file revealed (`filesShelf.tsx`); maximized
 * on Opened files, Minimize closes the shelf while it lists no file.
 */
export function ExplorerShelf({ environments }: { environments: ReadonlyArray<ShellEnvironment> }) {
  const { files } = useSyncExternalStore(openExplorerFiles.subscribe, openExplorerFiles.get);
  useSyncExternalStore(exploredEnvironment.subscribe, exploredEnvironment.get);
  useSyncExternalStore(onDidSelectThread, explorerSelected);
  const element = useRef<HTMLLIElement>(null);
  useReveal("explorer", element);
  if (environments.length === 0 && files.length === 0) return null;
  // Read on a change of the selection, the files or the environment explored, each of which re-renders the shelf.
  const highlighted = explorerHighlight();
  const names = new Map(environments.map((environment) => [environment.id, environment.name]));
  const entries = explorerEntries(
    environments.map((environment) => environment.id),
    files,
  );
  const fileMenu = (file: URI) => (event: React.MouseEvent) => {
    event.preventDefault();
    const local = localFileManager.get();
    const revealed =
      local !== undefined &&
      file.scheme === PULT_SCHEME &&
      file.authority.toLowerCase() === local.environmentId.toLowerCase();
    const actions: IAction[] = [
      toAction({ id: "copyFilePath", label: "Copy Path", run: () => run("copyFilePath", file) }),
      toAction({
        id: "copyRelativeFilePath",
        label: "Copy Relative Path",
        run: () => run("copyRelativeFilePath", file),
      }),
      ...(revealed
        ? [
            toAction({
              id: REVEAL_COMMAND,
              label: local.revealTitle,
              run: () => run(REVEAL_COMMAND, file),
            }),
          ]
        : []),
      toAction({ id: "closeExplorerFile", label: "Close", run: () => closeExplorerFile(file) }),
    ];
    void showShelfMenu({ x: event.clientX, y: event.clientY }, actions);
  };
  const environmentMenu = (environmentId: string) => (event: React.MouseEvent) => {
    event.preventDefault();
    void showShelfMenu({ x: event.clientX, y: event.clientY }, [
      toAction({
        id: "copyFilePath",
        label: "Copy Path",
        run: async () => run("copyFilePath", (await environmentFolder(environmentId)).uri),
      }),
    ]);
  };
  return (
    <li ref={element} className="pult-shelf pult-shelf-explorer" data-shelf={"explorer"}>
      <ShelfHeader
        shelf="explorer"
        label={SHELF_ICONS.explorer.label}
        viewOptions={filesViewOptions(false)}
        onMaximize={(maximized) => {
          if (!maximized) return void showTreeByHand();
          if (files.length === 0) closeShelf("explorer");
          else maximizeShelf(null);
        }}
        selected={
          explorerSelected() &&
          (highlighted === undefined || !entries.some((entry) => entry.key === highlighted))
        }
      />
      {entries.length > 0 ? (
        <ul className="pult-explorer-entries">
          {entries.map((entry) => (
            <li
              key={entry.key}
              className={entry.kind === "file" ? "pult-explorer-file" : undefined}
            >
              {entry.kind === "environment" ? (
                <EntryButton
                  icon="root-folder"
                  label={names.get(entry.environmentId) ?? entry.environmentId}
                  title={`Explore ${names.get(entry.environmentId) ?? entry.environmentId}'s projects`}
                  nested={false}
                  selected={entry.key === highlighted}
                  onClick={() => run("pult-shell.exploreEnvironment", entry.environmentId)}
                  onContextMenu={environmentMenu(entry.environmentId)}
                />
              ) : (
                <EntryButton
                  icon="file"
                  label={baseName(entry.file)}
                  detail={folderName(entry.file)}
                  title={
                    entry.file.scheme === "pult"
                      ? toHostPath(entry.file.path)
                      : entry.file.toString(true)
                  }
                  nested={entry.nested}
                  selected={entry.key === highlighted}
                  jumpKey={entry.key}
                  onClick={() => run("pult-shell.selectExplorer", entry.key)}
                  onContextMenu={fileMenu(entry.file)}
                />
              )}
              {entry.kind === "file" ? (
                <button
                  type="button"
                  className="pult-shelf-action pult-explorer-file-close"
                  title="Close"
                  aria-label={`Close ${baseName(entry.file)}`}
                  onClick={() => void closeExplorerFile(entry.file)}
                >
                  <i className="codicon codicon-close" aria-hidden />
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function EntryButton({
  icon,
  label,
  detail,
  title,
  nested,
  selected,
  jumpKey,
  onClick,
  onContextMenu,
}: {
  icon: string;
  label: string;
  detail?: string;
  title: string;
  nested: boolean;
  selected: boolean;
  /** The row's key among the jumps, for a row they reach. */
  jumpKey?: string;
  onClick: () => void;
  onContextMenu: (event: React.MouseEvent) => void;
}) {
  return (
    <button
      type="button"
      className={`pult-explorer-entry${nested ? " pult-explorer-entry-nested" : ""}${selected ? " pult-explorer-entry-selected" : ""}`}
      aria-current={selected || undefined}
      title={title}
      onClick={onClick}
      onContextMenu={onContextMenu}
    >
      <i className={`codicon codicon-${icon}`} aria-hidden />
      <span className="pult-explorer-entry-name">{label}</span>
      {detail !== undefined ? <span className="pult-explorer-entry-detail">{detail}</span> : null}
      {jumpKey !== undefined ? <JumpHint rowKey={jumpKey} /> : null}
    </button>
  );
}

function baseName(file: URI): string {
  return file.path.slice(file.path.lastIndexOf("/") + 1) || file.path;
}

/** The folder the file is in, by its name. */
function folderName(file: URI): string {
  const parent = file.path.slice(0, file.path.lastIndexOf("/"));
  return parent.slice(parent.lastIndexOf("/") + 1);
}
