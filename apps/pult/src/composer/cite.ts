import {
  getService,
  ICommandService,
  IContextKeyService,
  IEditorService,
  ILanguageFeaturesService,
  INotificationService,
} from "@codingame/monaco-vscode-api";
import { KeyCode, KeyMod } from "@codingame/monaco-vscode-api/vscode/vs/base/common/keyCodes";
import { EditorContextKeys } from "@codingame/monaco-vscode-api/vscode/vs/editor/common/editorContextKeys";
import {
  Action2,
  MenuId,
  MenuRegistry,
  registerAction2,
} from "@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions";
import { ContextKeyExpr } from "@codingame/monaco-vscode-api/vscode/vs/platform/contextkey/common/contextkey";
import { KeybindingWeight } from "@codingame/monaco-vscode-api/vscode/vs/platform/keybinding/common/keybindingsRegistry";
import { ICodeEditorService } from "@codingame/monaco-vscode-api/vscode/vs/editor/browser/services/codeEditorService.service";

import type { ICodeEditor } from "@codingame/monaco-vscode-api/vscode/vs/editor/browser/editorBrowser";
import { COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS } from "@t3tools/contracts/composerContext";

import { connection } from "../connection/index.ts";
import { rowComposer } from "../extensions/index.ts";
import { toHostPath } from "../files/paths.ts";
import { citeSource } from "../preview/citeSource.ts";
import { BrowserCapture, browserPassage } from "../preview/pane.tsx";
import { readerPassage } from "../reader/documents.ts";
import { selectionTarget } from "../threads/selection.ts";
import { threadStore } from "../threads/store.ts";
import { TURNS_PANE_ID, TurnsInput } from "../turns/input.ts";
import { citedPath, diffFile, type CitedCheckout } from "./citedPath.ts";
import { diffExcerpt } from "./diffExcerpt.ts";
import { composerStrip, HasComposerContext, stripTarget } from "./index.tsx";

const CITE_SELECTION = "pult-shell.citeSelection";

/** The changes view's and the Graph's diff sides (`src/changes/view.ts`), whose query names the change or the commit's file. */
const DIFF_SCHEME = "pult-diff";

/** Where Cite applies: a `pult:` file, a side of the changes view's diff, a preview tab (`src/preview/pane.tsx`) or a row's page of turns (`src/turns/`), while a thread or a project's draft is selected. */
const CITABLE = ContextKeyExpr.and(
  HasComposerContext,
  ContextKeyExpr.or(
    ContextKeyExpr.equals("resourceScheme", "pult"),
    ContextKeyExpr.equals("resourceScheme", DIFF_SCHEME),
    ContextKeyExpr.has("isInDiffEditor"),
    ContextKeyExpr.equals("activeEditor", "pult.shell.previewPane"),
    ContextKeyExpr.equals("activeEditor", TURNS_PANE_ID),
  ),
);

/** The selected thread's checkout (its worktree, else its project's root) or the draft's project's root, the selected Star's included (`selectionTarget`). */
function selectedCheckout(): CitedCheckout | undefined {
  const target = selectionTarget();
  if (target === undefined) return undefined;
  const root =
    "threadId" in target
      ? threadStore.thread(target.environmentId, target.threadId)?.checkoutRoot
      : threadStore.project(target.environmentId, target.projectId)?.root;
  return root === null || root === undefined
    ? undefined
    : { environmentId: target.environmentId, root };
}

/**
 * The changes view's diff `editor` is a side of, with both sides' lines and
 * the diff's mappings: the file its old side's `pult-diff:` query names
 * (`diffFile`), a change's or a Graph commit's.
 */
function changesDiff(
  diffs: ReturnType<ICodeEditorService["listDiffEditors"]>,
  editor: ICodeEditor,
) {
  const diff = diffs.find(
    (candidate) =>
      candidate.getOriginalEditor() === editor || candidate.getModifiedEditor() === editor,
  );
  const original = diff?.getOriginalEditor().getModel();
  const modified = diff?.getModifiedEditor().getModel();
  const mappings = diff?.getDiffComputationResult()?.changes2;
  if (
    original === null ||
    original === undefined ||
    modified === null ||
    modified === undefined ||
    mappings === undefined
  )
    return undefined;
  if (original.uri.scheme !== DIFF_SCHEME) return undefined;
  return {
    ...diffFile(original.uri.query),
    side: diff?.getOriginalEditor() === editor ? ("old" as const) : ("new" as const),
    original: original.getLinesContent(),
    modified: modified.getLinesContent(),
    mappings,
  };
}

/**
 * Cite (`pult-shell.citeSelection`, the palette's Pult: Cite Selection, and
 * Cite, first in a file's context menu and in either side of the changes
 * view's diff): the selected lines of the active file, or the cursor's line,
 * as a file comment in the selected thread's or draft's composer
 * (`view/citations.ts`), its path relative to the thread's
 * checkout, absolute for another checkout's file (`citedPath.ts`); in a diff, as a diff comment of the lines and the other side's
 * between them (`diffExcerpt.ts`), labelled with the diff's source; and the
 * composer shown under the file. From the reader, the selected passage
 * as it reads, under its source lines (`readerPassage`, `citePassage`), and
 * never another editor's lines. From a preview tab, before either, the text
 * its browser's menu captured or the active tab's selection
 * (`browserPassage`), with no lines, its source the project file behind the
 * page or its URL (`citeSource.ts`, `citeBrowserSelection`); in Pult.app the
 * page subscribes to the browser menu's Cite (`window.pultDesktop.onPreviewCite`).
 * Hidden for a file of the Explorer workspace, which has no thread.
 * Also Cmd+Alt+K (Ctrl+Alt+K off the Mac) in an editor, and a Quick Fix
 * (Cmd+.) on any non-empty selection in a thread's `pult:` file, first in the
 * list unless the selection touches a misspelled word (`cite-quick-fix`).
 * Registered before the workbench starts.
 */
export function registerCiteCommand(): void {
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: CITE_SELECTION,
          title: { value: "Cite Selection", original: "Cite Selection" },
          category: { value: "Pult", original: "Pult" },
          f1: true,
          precondition: CITABLE,
          keybinding: {
            primary: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyK,
            when: EditorContextKeys.editorTextFocus,
            weight: KeybindingWeight.WorkbenchContrib,
          },
        });
      }

      /** `captured`: the capture of the reader's context menu or selection action, and `comment` the key typed on it (`src/reader/pane.ts`), or of a browser's menu (`BrowserCapture`). */
      async run(
        accessor: Parameters<Action2["run"]>[0],
        captured?: unknown,
        comment?: string,
      ): Promise<void> {
        const editors = accessor.get(ICodeEditorService);
        const editorPanes = accessor.get(IEditorService);
        // The view's module first, so what is cited is read and written with no wait between.
        const citations = await import("../../view/citations.ts");
        const notify = async (message: string) =>
          (await getService(INotificationService)).info(message);
        // The composer and its checkout as Cite was asked, before the browser answers.
        const { activeEditor } = editorPanes;
        const target = stripTarget(activeEditor);
        if (rowComposer(activeEditor)?.options.replyBox?.locked.get() === true)
          return void (await notify("Your reply is on its way. Cite again once it is sent."));
        const checkout = selectedCheckout();
        const browser = await browserPassage(editorPanes, captured);
        if (typeof browser === "string") return void (await notify(browser));
        if (browser !== undefined) {
          if (target === null)
            return void (await notify("Cite cites into the selected thread's composer."));
          if (browser.text.length > COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS)
            return void (await notify("The selection is too long to cite. Select less."));
          const url = browser.input.url;
          if (url === null) throw new Error("Cite took a selection from a browser with no page.");
          const environmentId = browser.input.environmentId;
          const source = citeSource(url, connection.environment(environmentId)?.httpBaseUrl);
          const cited = citations.citeBrowserSelection(target, {
            path:
              source.kind === "url"
                ? source.url
                : citedPath(checkout, { environmentId, hostPath: source.hostPath }),
            text: browser.text,
          });
          if (!cited)
            return void (await notify("The composer is not ready yet. Try again in a moment."));
          return composerStrip.setOpen(true);
        }
        const passage = readerPassage(editorPanes, captured);
        const editor = editors.getFocusedCodeEditor() ?? editors.getActiveCodeEditor();
        const model = editor?.getModel();
        const selection = editor?.getSelection();
        if (typeof passage === "string") return void (await notify(passage));
        if (passage !== undefined) {
          if (target === null)
            return void (await notify("Cite cites into the selected thread's composer."));
          if (passage.text.length > COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS)
            return void (await notify("The selection is too long to cite. Select less."));
          const cited = citations.citePassage(target, {
            path: citedPath(selectedCheckout(), {
              environmentId: passage.file.authority,
              hostPath: toHostPath(passage.file.path),
            }),
            startLine: passage.startLine,
            endLine: passage.endLine,
            text: passage.text,
            ...(comment === undefined ? {} : { comment }),
          });
          if (!cited)
            return void (await notify("The composer is not ready yet. Try again in a moment."));
          // A page shows its reply box itself.
          if (!(activeEditor instanceof TurnsInput)) composerStrip.setOpen(true);
          return;
        }
        if (
          editor === null ||
          editor === undefined ||
          model === null ||
          model === undefined ||
          selection === null ||
          selection === undefined
        ) {
          return void (await notify("Cite takes lines of an open file."));
        }
        if (target === null)
          return void (await notify("Cite cites into the selected thread's composer."));
        // A selection ending at a line's start does not take that line.
        const endLine =
          selection.endLineNumber > selection.startLineNumber && selection.endColumn === 1
            ? selection.endLineNumber - 1
            : selection.endLineNumber;
        const diff = changesDiff(editors.listDiffEditors(), editor);
        let cited: boolean;
        if (diff !== undefined) {
          const excerpt = diffExcerpt({ ...diff, startLine: selection.startLineNumber, endLine });
          if (excerpt === null) return void (await notify("Cite takes lines of the diff."));
          cited = citations.citeDiffLines(target, {
            ...excerpt,
            path: citedPath(selectedCheckout(), diff),
            source: diff.source,
            side: diff.side === "old" ? "deletions" : "additions",
            startLine: selection.startLineNumber,
            endLine,
          });
        } else if (model.uri.scheme === "pult") {
          cited = citations.citeFileLines(target, {
            path: citedPath(selectedCheckout(), {
              environmentId: model.uri.authority,
              hostPath: toHostPath(model.uri.path),
            }),
            startLine: selection.startLineNumber,
            endLine,
            contents: model.getValue(),
          });
        } else {
          return void (await notify("Cite takes lines of a thread's file or of its changes."));
        }
        if (!cited)
          return void (await notify("The composer is not ready yet. Try again in a moment."));
        composerStrip.setOpen(true);
      }
    },
  );
  window.pultDesktop?.onPreviewCite(
    ({ webContentsId, text }) =>
      void getService(ICommandService).then((commands) =>
        commands.executeCommand(CITE_SELECTION, new BrowserCapture(webContentsId, text)),
      ),
  );
  MenuRegistry.appendMenuItem(MenuId.EditorContext, {
    command: { id: CITE_SELECTION, title: "Cite" },
    group: "navigation",
    order: -1000,
    when: CITABLE,
  });
  void Promise.all([getService(ILanguageFeaturesService), getService(IContextKeyService)]).then(
    ([features, contextKeys]) =>
      features.codeActionProvider.register("*", {
        providedCodeActionKinds: ["quickfix"],
        provideCodeActions(model, range) {
          const citable =
            !range.isEmpty() &&
            model.uri.scheme === "pult" &&
            HasComposerContext.getValue(contextKeys) === true;
          const actions = citable
            ? [{ title: "Cite", kind: "quickfix", command: { id: CITE_SELECTION, title: "Cite" } }]
            : [];
          return { actions, dispose() {} };
        },
      }),
  );
}
