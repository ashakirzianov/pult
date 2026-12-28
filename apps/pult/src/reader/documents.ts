// What the reader's pane (`pane.ts`) and a row's page of turns (`src/turns/pane.ts`) share: the
// frame `render.ts` renders into, its find bar, its links and file chips, and its selection, which Cite
// (`src/composer/cite.ts`) takes (`readerPassage`) and Type to cite shows over.
import {
  IClipboardService,
  ICommandService,
  IEditorGroupsService,
  type IEditorService,
  StandaloneServices,
} from "@codingame/monaco-vscode-api";
import { type IAction, toAction } from "@codingame/monaco-vscode-api/vscode/vs/base/common/actions";
import { isMacintosh } from "@codingame/monaco-vscode-api/vscode/vs/base/common/platform";
import type { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { IContextMenuService } from "@codingame/monaco-vscode-api/vscode/vs/platform/contextview/browser/contextView.service";
import {
  type EditorInput,
  SimpleEditorPane,
} from "@codingame/monaco-vscode-workbench-service-override/common";
import { COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS } from "@t3tools/contracts/composerContext";
import {
  buildFileLinkParentSuffixByPath,
  fileLinkLabel,
  resolvePathLinkTarget,
  splitFilePathPosition,
} from "@t3tools/shared/fileLinks";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";

import type { ThreadViewMounts } from "../../view/main.tsx";
import type { MountedReaderSelection } from "../../view/ReaderSelection.tsx";
import { keptRoot } from "../changes/kept.ts";
import { stripTarget } from "../composer/index.tsx";
import { connection } from "../connection/index.ts";
import { isLoopback } from "../connection/probe.ts";
import { toHostPath, toUriPath } from "../files/paths.ts";
import { openDocumentFile } from "../threads/files.ts";
import { threadView } from "../threads/pane.tsx";
import { selectionTarget, selectThread } from "../threads/selection.ts";
import { ReaderFind } from "./find.ts";
import { frontmatterRefPath } from "./frontmatter.ts";
import {
  type Chip,
  type Chips,
  createReaderFrame,
  followImageClicks,
  linkAt,
  type PageLink,
  type ReaderFrame,
} from "./render.ts";
import type { Passage } from "./selection.ts";

/** Cite's command (`src/composer/cite.ts`), which the context menu runs with its capture. */
const CITE_SELECTION = "pult-shell.citeSelection";

/** The composer Cite would cite `input`'s passage into (`stripTarget`), as a capture compares it. */
const targetKey = (input: EditorInput) => JSON.stringify(stripTarget(input));

/**
 * A pane's selection as Cite takes it, read against the tab it was made
 * in, the version of the text the page showed and the selection's
 * composer, so a change of any refuses it rather than cite stale lines.
 */
class DocumentsCapture {
  constructor(
    readonly pane: DocumentsPane,
    readonly input: EditorInput,
    readonly version: number | string,
    readonly target: string,
    readonly passage: Passage | undefined,
  ) {}
}

/** A passage of a reader's page to cite: its file, the text as the page shows it, and the one-based, inclusive source lines it came from. */
export interface ReaderPassage {
  readonly file: URI;
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
}

/**
 * What Cite takes from a reader: the passage its context menu captured
 * (`captured`), else, when the active editor is a reader, its selection now;
 * a refusal in words when that no longer holds or holds nothing to cite.
 * Undefined when neither is a reader's, so Cite takes a text editor's lines:
 * a reader never falls back on another editor's selection.
 */
export function readerPassage(
  editors: IEditorService,
  captured: unknown,
): ReaderPassage | string | undefined {
  const pane = editors.activeEditorPane;
  const capture =
    captured instanceof DocumentsCapture
      ? captured
      : pane instanceof DocumentsPane
        ? pane.capture()
        : undefined;
  if (capture !== undefined) return capture.pane.passageOf(capture);
  return pane instanceof DocumentsPane ? "The preview has not rendered yet." : undefined;
}

/** A Markdown document's inline code and frontmatter refs naming files, drawn as the thread view's chips (`render.ts`). */
export function documentChips(view: ThreadViewMounts, file: URI): Chips {
  const theme = () =>
    getComputedStyle(document.documentElement).colorScheme.includes("dark") ? "dark" : "light";
  return (codes, values) => {
    const files = codes.flatMap((code) => {
      const candidate = view.chipCandidate(code);
      if (candidate === null) return [];
      // A `~/` path from the home the document sits in, as the thread view reads one from its checkout.
      const path = candidate.startsWith("~/")
        ? resolvePathLinkTarget(candidate, toHostPath(file.path))
        : candidate;
      return [{ code, position: splitFilePathPosition(path) }];
    });
    // A frontmatter ref joined to the document's folder, its label the name it spells.
    const kept = keptRoot(file.authority);
    const refs = values.flatMap((value) => {
      const named = frontmatterRefPath(value, file.path, kept === null ? null : toUriPath(kept));
      return named === undefined || view.chipCandidate(named.file) === null
        ? []
        : [{ value, ...named }];
    });
    const suffixes = buildFileLinkParentSuffixByPath(files.map(({ position }) => position.path));
    const refSuffixes = buildFileLinkParentSuffixByPath(refs.map(({ named }) => named));
    // Drawn from the text alone: the click resolves it, a miss its menu.
    const drawn = { codes: new Map<string, Chip>(), refs: new Map<string, Chip>() };
    for (const { code, position } of files)
      drawn.codes.set(code, {
        markup: view.readerChip(position.path, fileLinkLabel(position, suffixes), theme()),
        file: code,
      });
    for (const { value, named, file } of refs)
      drawn.refs.set(value, {
        markup: view.readerChip(file, fileLinkLabel({ path: named }, refSuffixes), theme()),
        file,
      });
    return drawn;
  };
}

/** A menu's action that copies `text`. */
const copyAction = (id: string, label: string, text: string) =>
  toAction({
    id: `pult-shell.reader.${id}`,
    label,
    run: () => StandaloneServices.get(IClipboardService).writeText(text),
  });

/** A link's menu action, which copies its address. */
const copyLink = (address: string) => copyAction("copyLink", "Copy Link", address);

/** A pane over a reader's frame. */
export abstract class DocumentsPane extends SimpleEditorPane {
  protected readonly frame: ReaderFrame = createReaderFrame({
    onDocument: (doc) => {
      doc.addEventListener("contextmenu", (event) => this.showContextMenu(event));
      doc.addEventListener("click", (event) => {
        // A chip a link's text draws is the link's.
        const link = linkAt(event.target);
        if (link === undefined) this.openChip(event);
        else this.openLink(link);
      });
      // An image opens in the thread view's lightbox, as a message's does.
      followImageClicks(
        doc,
        (images, index) => void threadView().then((view) => view.showImage(images, index)),
      );
      doc.addEventListener("keydown", (event) => {
        if (event.key !== "Escape" || !this.find?.opened) return;
        event.preventDefault();
        this.find.hide();
      });
      // Focus inside the frame never reaches the workbench's own tracking, so its group is
      // activated here, and Cite reads this reader rather than another group's editor.
      doc.defaultView?.addEventListener("focus", () =>
        StandaloneServices.get(IEditorGroupsService).activateGroup(this.group),
      );
    },
    onRendered: (doc) => {
      this.followSelection(doc);
      this.find?.refresh();
      this.rendered(doc);
    },
  });
  /** The find bar, made with the pane's element (`holdFrame`). */
  protected find: ReaderFind | undefined;
  /** The thread's selection action on the frame's document, mounted on its first render. */
  private selectionAction:
    | { readonly doc: Document; readonly mounted: Promise<MountedReaderSelection> }
    | undefined;

  /** Why a selection of no one document's text is not cited. */
  protected abstract readonly uncitable: string;

  /** The file the frame's document is, by its index on a page of turns (`Passage`). */
  protected abstract documentAt(index: number | undefined): URI | undefined;

  /** The version of what the frame shows, none before it renders. */
  protected abstract shownVersion(): number | string | undefined;

  /** Whether the frame still shows `version`, and it is still the latest. */
  protected abstract isCurrent(version: number | string): boolean;

  /** The frame rendered into `doc`. */
  protected rendered(_doc: Document): void {}

  /** A chip's click on `input`'s page opened its file, now the active editor unless the user picked none. */
  protected openedFile(_input: EditorInput): void {}

  /** The frame and its find bar, put in the pane's `element`. */
  protected holdFrame(element: HTMLElement): void {
    this.find = new ReaderFind(this.frame, element, () => this.focus());
    this._register(this.find);
    element.append(this.frame.element, this.find.getDomNode());
    // The frame passes its chords to its element (`render.ts`), so they reach here from inside it too.
    element.addEventListener("keydown", (event) => this.findKey(event));
  }

  /**
   * The find bar's keys, ahead of the workbench's keybindings, which the
   * reader's page has no editor for: Cmd+F opens it, with the page's
   * selection as its text; while it is open Cmd+G and Cmd+Shift+G, and Enter
   * and Shift+Enter in its input, go to the next and the previous match.
   */
  private findKey(event: KeyboardEvent): void {
    const find = this.find!;
    const chord = isMacintosh
      ? event.metaKey && !event.ctrlKey && !event.altKey
      : event.ctrlKey && !event.metaKey && !event.altKey;
    const key = event.key.toLowerCase();
    let act: () => void;
    if (chord && !event.shiftKey && key === "f") {
      const selected = this.frame.selection()?.text.replace(/\s+/g, " ").trim();
      act = () => find.open(selected === "" ? undefined : selected);
    } else if (find.opened && chord && key === "g") act = () => find.find(event.shiftKey);
    else if (
      find.opened &&
      event.key === "Enter" &&
      !event.isComposing &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      find.getFindInputDomNode().contains(event.target as Node)
    )
      act = () => find.find(event.shiftKey);
    else return;
    event.preventDefault();
    event.stopPropagation();
    act();
  }

  /**
   * A link's click: a thread's (`t3-thread:`) selects the thread, and a web
   * page opens in the system's browser; any other address, and a loopback one
   * of a document on another machine, opens nothing yet, which the link's
   * menu says.
   */
  private openLink({ element, address }: PageLink): void {
    const miss = (why: string) => this.showCopyMenu(copyLink(address), this.under(element), why);
    const thread = parseThreadLinkHref(address);
    if (thread === null) {
      const url = URL.canParse(address) ? new URL(address) : undefined;
      if (url === undefined || !/^https?:$/.test(url.protocol))
        return miss("Pult does not open this kind of link from a document yet.");
      if ((isLoopback(url.hostname) || url.hostname === "0.0.0.0") && !this.onThisMachine(element))
        return miss(`${url.host} is on the document's machine, not this one.`);
      // The desktop hands a new window's web page to the system's browser.
      window.open(address, "_blank", "noopener,noreferrer");
      return;
    }
    if (thread.environmentId === null) return miss("This thread's link names no environment.");
    const environment = connection.environment(thread.environmentId);
    if (environment === undefined) return miss("This thread's environment is not connected.");
    selectThread(environment.environmentId, thread.threadId).catch((error: unknown) =>
      miss(`Could not open this thread: ${error instanceof Error ? error.message : String(error)}`),
    );
  }

  /** Whether the document `element` is in is on this machine: its environment is Pult.app's own, or on a loopback host. */
  private onThisMachine(element: Element): boolean {
    const document = this.documentAt(this.frame.turnOf(element));
    const environment = document && connection.environment(document.authority);
    return (
      environment !== undefined &&
      (environment.environmentId === connection.localEnvironment?.environmentId ||
        isLoopback(new URL(environment.httpBaseUrl).hostname))
    );
  }

  /** The point of the shell's page under `element` of the frame's. */
  private under(element: Element) {
    const frame = this.frame.element.getBoundingClientRect();
    const bounds = element.getBoundingClientRect();
    return { x: frame.left + bounds.left, y: frame.top + bounds.bottom };
  }

  /**
   * A file chip's click (`render.ts`, `chips`): its file opened as the
   * thread view's chip opens one, a miss the chip's menu headed by why.
   */
  private openChip(event: MouseEvent): void {
    const target = event.target as Element | null;
    const chip = target?.closest?.("[data-pult-file]");
    const code = chip?.getAttribute("data-pult-file");
    const { input } = this;
    if (chip == null || code == null || input === undefined) return;
    const anchor = this.under(chip);
    const document = this.documentAt(this.frame.turnOf(chip));
    if (document === undefined)
      return this.showChipMenu(chip, anchor, `No file at ${code}: its document is not known.`);
    void threadView()
      .then(async (view) => {
        const candidate = view.chipCandidate(code);
        if (candidate === null) return `No file at ${code}: it names no file.`;
        const { path, line, endLine } = splitFilePathPosition(candidate);
        return openDocumentFile(
          document.authority,
          document.path,
          path,
          line ?? null,
          endLine ?? null,
        );
      })
      .catch(
        (error: unknown) =>
          `Could not open ${code}: ${error instanceof Error ? error.message : String(error)}`,
      )
      .then((miss) => {
        if (miss === undefined) this.openedFile(input);
        else this.showChipMenu(chip, anchor, miss);
      });
  }

  /** A chip's menu: Copy its text as written, under the miss's text when its click opened nothing. */
  private showChipMenu(chip: Element, anchor: { x: number; y: number }, miss?: string): void {
    const text = chip.getAttribute("data-pult-text") ?? "";
    this.showCopyMenu(copyAction("copyChip", `Copy ${text}`, text), anchor, miss);
  }

  /** The menu of one `copy`, under the miss's text when a click opened nothing. */
  private showCopyMenu(copy: IAction, anchor: { x: number; y: number }, miss?: string): void {
    const head =
      miss === undefined
        ? []
        : [toAction({ id: "pult-shell.reader.miss", label: miss, enabled: false, run: () => {} })];
    StandaloneServices.get(IContextMenuService).showContextMenu({
      getAnchor: () => anchor,
      getActions: () => [...head, copy],
    });
  }

  /** The page's selection now, read against the tab, the version shown and the composer; none before the page renders. */
  capture(): DocumentsCapture | undefined {
    const { input } = this;
    const version = this.shownVersion();
    if (input === undefined || version === undefined) return undefined;
    return new DocumentsCapture(this, input, version, targetKey(input), this.frame.selection());
  }

  /** The captured passage while its tab, its text and the composer are as they were, else why not. */
  passageOf(capture: DocumentsCapture): ReaderPassage | string {
    if (this.input !== capture.input || !this.isVisible())
      return "The preview shows another file now. Select the passage again.";
    if (!this.isCurrent(capture.version))
      return "The page changed since the selection. Select the passage again.";
    if (targetKey(capture.input) !== capture.target)
      return "Another composer is in use since the selection. Select the passage again.";
    const { passage } = capture;
    if (passage === undefined) return "Select text in the preview to cite it.";
    const file = this.documentAt(passage.document);
    if (passage.lines === undefined || file === undefined) return this.uncitable;
    const { start, end } = passage.lines;
    return { file, text: passage.text, startLine: start, endLine: end };
  }

  /**
   * The page's selection's context menu, the workbench's: Cite, while a
   * thread or draft is selected, with the selection as it was when the menu
   * opened, and Copy. On a link that leaves the page Copy Link, its address,
   * ahead of them. On a file chip the chip's, Copy its text. With nothing
   * selected the browser's own, none in the desktop.
   */
  private showContextMenu(event: MouseEvent): void {
    const frame = this.frame.element.getBoundingClientRect();
    const anchor = { x: frame.left + event.clientX, y: frame.top + event.clientY };
    const link = linkAt(event.target);
    const chip = (event.target as Element | null)?.closest?.("[data-pult-text]");
    if (link === undefined && chip != null) {
      event.preventDefault();
      return this.showChipMenu(chip, anchor);
    }
    const capture = this.capture();
    const actions = link === undefined ? [] : [copyLink(link.address)];
    if (capture?.passage !== undefined) {
      // A page of turns with no reply box has no composer to cite into.
      if (selectionTarget() !== undefined && stripTarget(capture.input) !== null)
        actions.push(
          toAction({
            id: CITE_SELECTION,
            label: "Cite",
            run: () =>
              StandaloneServices.get(ICommandService).executeCommand(CITE_SELECTION, capture),
          }),
        );
      actions.push(copyAction("copy", "Copy", capture.passage.text));
    }
    if (actions.length === 0) return;
    event.preventDefault();
    StandaloneServices.get(IContextMenuService).showContextMenu({
      getAnchor: () => anchor,
      getActions: () => actions,
    });
  }

  /**
   * The thread's "Type to cite" on the page's selection: it offers what Cite
   * would take, captured as it shows, while a composer is there to take it,
   * and cites through Cite, a typed key starting the comment.
   */
  private followSelection(doc: Document): void {
    if (this.selectionAction?.doc !== doc) {
      void this.selectionAction?.mounted.then((action) => action.dispose());
      const mounted = threadView().then((view) =>
        view.mountReaderSelection(this.frame.element, doc, {
          capture: () => {
            const capture = this.capture();
            const passage = capture?.passage;
            if (capture === undefined || passage?.lines === undefined) return undefined;
            if (stripTarget(capture.input) === null) return undefined;
            const tooLong = passage.text.length > COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS;
            return { capture, tooLong };
          },
          cite: (capture, comment) =>
            void StandaloneServices.get(ICommandService).executeCommand(
              CITE_SELECTION,
              capture,
              comment,
            ),
        }),
      );
      this.selectionAction = { doc, mounted };
    }
    void this.selectionAction.mounted.then((action) => action.update());
  }

  override dispose(): void {
    void this.selectionAction?.mounted.then((action) => action.dispose());
    super.dispose();
  }

  override focus(): void {
    this.frame.element.contentWindow?.focus();
  }

  override layout(dimension: Parameters<SimpleEditorPane["layout"]>[0]): void {
    super.layout(dimension);
    this.find?.layout(dimension.width);
  }
}
