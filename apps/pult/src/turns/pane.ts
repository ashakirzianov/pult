// A row's page of turns (`ExtensionPage`), an ask's: its turns in order in one reader's frame
// (`src/reader/render.ts`), each its Markdown file read once and, under it, its author's line; while
// the row is on Settled its status after the last; and under them the row's reply box
// (`replyBox`, `src/extensions/`), upstream's composer with no model control and no menus. Cite, chips, find and
// images are the reader's (`src/reader/documents.ts`), each against the turn's own file.
import {
  getService,
  IEditorService,
  INotificationService,
  IThemeService,
  StandaloneServices,
  type IEditorGroup,
  type IInstantiationService,
} from "@codingame/monaco-vscode-api";
import type { CancellationToken } from "@codingame/monaco-vscode-api/vscode/vs/base/common/cancellation";
import { getCodiconFontCharacters } from "@codingame/monaco-vscode-api/vscode/vs/base/common/codiconsUtil";
import type { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import {
  type EditorInput,
  type IEditorSerializer,
  registerEditorPane,
  registerEditorSerializer,
} from "@codingame/monaco-vscode-workbench-service-override/common";
import type { ExtensionTurn } from "@t3tools/contracts/extensionUi";

// The workbench's own icons, inlined: the frame's policy loads only `data:` URLs.
import codicons from "../../node_modules/@codingame/monaco-vscode-api/vscode/src/vs/base/browser/ui/codicons/codicon/codicon.ttf?inline";
import type { MountedView } from "../../view/main.tsx";
import { onDidChangeKept } from "../changes/kept.ts";
import { connection } from "../connection/index.ts";
import { followComposerHeight } from "../composer/height.ts";
import {
  extensionRows,
  openedFromTurns,
  openPoster,
  replyBox,
  routePoster,
  turnsShown,
} from "../extensions/index.ts";
import { items } from "../extensions/items.ts";
import { rowId } from "../extensions/ui.ts";
import { toUriPath } from "../files/paths.ts";
import { pultResource } from "../files/workspace.ts";
import { allowFileDrops } from "../nativeFileDrop.ts";
import { allowNativeScroll } from "../nativeScroll.ts";
import { allowNativeTextMenu } from "../nativeTextMenu.ts";
import { posterName } from "../panel/poster.ts";
import { documentChips, DocumentsPane } from "../reader/documents.ts";
import { starMarks, starStillUrl } from "../stars/mark.ts";
import { starById, starStore } from "../stars/model.ts";
import { threadView } from "../threads/pane.tsx";
import { projectIcons, projectIconUri, threadProjectIcon } from "../threads/projectIcon.ts";
import { threadStore } from "../threads/store.ts";
import { type SavedTurns, TURNS_PANE_ID, TurnsInput } from "./input.ts";
import { lastShown } from "./shown.ts";
import { turnTime } from "./time.ts";
import "./turns.css";

/** A turn's author as its line shows it: an image, or a codicon, the name, and what the name opens. */
interface Author {
  readonly icon: { readonly image: string } | { readonly codicon: string };
  readonly name: string;
  readonly open: (() => Promise<void>) | null;
}

function authorOf(environmentId: string, author: ExtensionTurn["author"]): Author {
  if ("user" in author) return { icon: { codicon: "account" }, name: "You", open: null };
  const poster = routePoster(author);
  if ("label" in poster) return { icon: { codicon: poster.icon }, name: poster.label, open: null };
  const thread = "thread" in poster ? threadStore.thread(environmentId, poster.thread) : undefined;
  const star = "star" in poster ? starById(poster.star) : undefined;
  const image =
    star !== undefined
      ? starStillUrl(star, starMarks.get())
      : thread !== undefined
        ? projectIconUri(threadProjectIcon(thread)).toString(true)
        : "";
  return {
    // A favicon upstream's cache would not keep is a URL of the server's, which the frame loads none of.
    icon: image.startsWith("data:") ? { image } : { codicon: "comment-discussion" },
    name: posterName({ environmentId, poster }, starById, () => thread?.title),
    open:
      star === undefined && thread === undefined ? null : () => openPoster(environmentId, poster),
  };
}

/** The icon's element in `doc`, none drawn for a codicon the workbench lacks. */
function iconElement(doc: Document, icon: Author["icon"]): HTMLElement {
  if ("image" in icon) {
    const element = doc.createElement("img");
    element.alt = "";
    element.src = icon.image;
    return element;
  }
  const element = doc.createElement("i");
  element.ariaHidden = "true";
  const glyph = getCodiconFontCharacters()[icon.codicon];
  element.textContent = glyph === undefined ? "" : String.fromCodePoint(glyph);
  return element;
}

/** A line under a turn, its content drawn by `draw` when what it shows (`shows`) changes, and the turn named by its `label` where it has one. */
interface Line {
  readonly draw: () => void;
}

function line(
  doc: Document,
  className: string,
  content: () => {
    readonly shows: string;
    readonly label?: string;
    readonly draw: () => ReadonlyArray<Node>;
  } | null,
) {
  const element = doc.createElement("div");
  element.className = `pult-turn-line ${className}`;
  let shown: string | null | undefined;
  const draw = () => {
    const next = content();
    // The turn, an article, is named by its author's line, once the line is in it.
    if (next?.label !== undefined) element.parentElement?.setAttribute("aria-label", next.label);
    const shows = next?.shows ?? null;
    if (shows === shown) return;
    shown = shows;
    element.hidden = next === null;
    element.replaceChildren(...(next?.draw() ?? []));
  };
  draw();
  return { element, draw };
}

interface ShownPage {
  readonly row: string;
  readonly files: ReadonlyArray<string>;
  readonly version: string;
}

class TurnsPane extends DocumentsPane {
  protected override readonly uncitable = "Select text of one turn to cite it.";
  private readonly content = document.createElement("div");
  private readonly notice = document.createElement("div");
  private readonly box = document.createElement("div");
  /** The page the frame shows: its row, and its turns' files, taken from what was built (`building`) as it lands in the frame. */
  private shown: ShownPage | undefined;
  private building: ShownPage | undefined;
  /** The turn the page opened at, or the one added, held at the top as the sizes around it settle, until the user moves. */
  private holding: number | undefined;
  /** The latest `renderInput`, whose disposal alone takes the reply box away. */
  private run = 0;
  /** The lines under the turns the frame shows. */
  private lines: Line[] = [];
  private mounted: { readonly key: string; readonly dispose: () => void } | undefined;
  private readonly sizes = new ResizeObserver(() => this.fit());

  constructor(group: IEditorGroup) {
    super(TURNS_PANE_ID, group);
  }

  initialize(): HTMLElement {
    const element = document.createElement("div");
    element.className = "pult-turns";
    this.content.className = "pult-turns-content";
    this.notice.className = "pult-turns-notice";
    this.box.className = "pult-turns-box";
    // The box is upstream's composer: its scrollers, its field's menu.
    allowNativeScroll(this.box);
    allowNativeTextMenu(this.box);
    this.holdFrame(this.content);
    this.frame.element.setAttribute("aria-label", "Turns");
    this.content.append(this.box);
    // The page's own moves end the hold: the find bar's, the reply box's keys.
    for (const event of ["keydown", "pointerdown"])
      this.content.addEventListener(event, () => (this.holding = undefined), { capture: true });
    element.append(this.content, this.notice);
    return element;
  }

  protected override createEditor(parent: HTMLElement): void {
    super.createEditor(parent);
    const group = parent.closest<HTMLElement>(".editor-group-container");
    if (group === null) throw new Error("The turns pane is in no editor group's element.");
    // Files dropped on the box attach to it.
    allowFileDrops(group, () => this.group.activeEditorPane === this);
  }

  /** What the frame shows of the tab's own row: none while it still shows the row of the tab before. */
  private shownOf(input: EditorInput | undefined) {
    return input instanceof TurnsInput && this.shown?.row === rowId(input) ? this.shown : undefined;
  }

  protected override documentAt(index: number | undefined): URI | undefined {
    const { input } = this;
    const file = index === undefined ? undefined : this.shownOf(input)?.files[index];
    return file === undefined || !(input instanceof TurnsInput)
      ? undefined
      : pultResource(input.environmentId, toUriPath(file));
  }

  protected override shownVersion(): string | undefined {
    return this.shownOf(this.input)?.version;
  }

  protected override isCurrent(version: number | string): boolean {
    return this.shownVersion() === version;
  }

  protected override openedFile(input: EditorInput): void {
    const file = StandaloneServices.get(IEditorService).activeEditor?.resource;
    if (input instanceof TurnsInput && file !== undefined) openedFromTurns(input, file);
  }

  protected override rendered(doc: Document): void {
    const view = doc.defaultView!;
    this.shown = this.building;
    this.reveal();
    // Its lines are in their turns now, which they name.
    for (const each of this.lines) each.draw();
    // Once per document, which outlives its renders.
    if (![...doc.fonts].some((font) => font.family === "codicon")) {
      doc.fonts.add(new view.FontFace("codicon", `url(${codicons})`));
      for (const event of ["wheel", "touchmove", "pointerdown", "keydown"])
        doc.addEventListener(event, () => (this.holding = undefined), {
          capture: true,
          passive: true,
        });
    }
    this.sizes.disconnect();
    this.sizes.observe(doc.body);
    this.sizes.observe(this.frame.element);
    this.fit();
  }

  /** The frame is hidden while it still shows the page of another tab. */
  private reveal(): void {
    const own = this.shownOf(this.input) !== undefined;
    this.frame.element.style.visibility = own ? "" : "hidden";
  }

  /**
   * The frame as tall as its turns, down to the room over the reply box, where it scrolls, and the
   * box's gutters the turns': upstream widens them by the viewport, the frame's for the turns.
   */
  private fit(): void {
    const doc = this.frame.element.contentDocument;
    const height = doc?.body?.getBoundingClientRect().height ?? 0;
    if (height === 0) return;
    this.frame.element.style.flexBasis = `${Math.ceil(height)}px`;
    const wide = doc!.defaultView!.matchMedia("(min-width: 640px)").matches;
    this.content.classList.toggle("pult-turns-narrow", !wide);
    if (this.holding !== undefined) this.frame.revealTurn(this.holding);
  }

  async renderInput(
    input: EditorInput,
    _options: unknown,
    _context: unknown,
    token: CancellationToken,
  ) {
    if (!(input instanceof TurnsInput)) return { dispose: () => {} };
    // The turns are drawn by the thread view's stylesheets, which come with the view.
    const view = await threadView();
    // The same tab may have been left and opened again meanwhile.
    if (this.input !== input || token.isCancellationRequested) return { dispose: () => {} };
    const run = ++this.run;
    let disposed = false;
    /** Whether a turn the page shows could not be read. */
    let unread = false;
    /** The files the last render asked for, or `undefined` to render whatever they are. */
    let asked: string | undefined;

    const render = async (turns: ReadonlyArray<ExtensionTurn>) => {
      const files = turns.map((turn) => turn.file);
      const version = JSON.stringify(files);
      asked = version;
      const texts = await Promise.all(files.map((file) => input.text(file)));
      if (disposed || asked !== version) return;
      const row = rowId(input);
      const before = this.shownOf(input);
      let lines: Line[] = [];
      // A page with no turns, a channel's before its first message, builds none to say so below.
      if (turns.length === 0) {
        this.lines = lines;
        this.building = { row, files, version };
      }
      const shown = await this.frame.showTurns(
        turns.map((turn, index) => {
          const read = texts[index]!;
          const uri = pultResource(input.environmentId, toUriPath(turn.file));
          return {
            source: "text" in read ? read.text : "",
            readImage: (src: string) => input.image(turn.file, src),
            chips: documentChips(view, uri),
            after: (doc: Document) => {
              // The frame builds the turns in order, and all of them again when the browser reloads it.
              if (index === 0) {
                this.lines = lines = [];
                this.building = { row, files, version };
              }
              const author = line(doc, "", () => this.authorContent(doc, input, turn));
              lines.push(author);
              const elements: Node[] = [author.element];
              if ("failed" in read) {
                const failed = doc.createElement("p");
                failed.className = "pult-turn-failed";
                failed.textContent = `This turn could not be read: ${read.failed}`;
                elements.unshift(failed);
              }
              if (index === turns.length - 1) {
                const status = line(doc, "pult-turn-status", () => this.statusContent(doc, input));
                lines.push(status);
                elements.push(status.element);
              }
              return elements;
            },
          };
        }),
        { fresh: before === undefined, wrapCode: view.codeWrap() },
      );
      if (!shown || disposed || asked !== version) return;
      unread = texts.some((read) => "failed" in read);
      turnsShown(input, lastShown(files, texts));
      // Opened, or with a turn added, at its latest turn.
      if (before === undefined || before.files.length < files.length) {
        this.holding = files.length - 1;
        this.frame.revealTurn(this.holding);
      }
    };

    const update = () => {
      const row = input.row()?.row;
      const page = row?.open.page;
      this.content.hidden = page === undefined;
      this.notice.hidden = page !== undefined;
      this.notice.textContent =
        input.gone || (row !== undefined && page === undefined) ? "This is no longer there." : "";
      this.reveal();
      this.mountBox(view, page === undefined ? undefined : input);
      if (page === undefined) return;
      for (const each of this.lines) each.draw();
      if (asked !== JSON.stringify(page.turns.map((turn) => turn.file))) void render(page.turns);
    };
    const again = () => {
      asked = undefined;
      update();
    };
    const stops = [
      extensionRows.subscribe(update),
      starStore.subscribe(update),
      starMarks.subscribe(update),
      threadStore.subscribe(update),
      projectIcons.onDidChange(update),
      view.onDidChangeCodeWrap(again),
      onDidChangeKept(again),
      this.onReady(input.environmentId, () => {
        if (unread) again();
      }),
      this.followReply(input),
    ];
    const themes = StandaloneServices.get(IThemeService).onDidColorThemeChange(again);
    update();
    return {
      dispose: () => {
        disposed = true;
        this.find?.dismiss();
        for (const stop of stops) stop();
        themes.dispose();
        if (this.run === run) this.mountBox(view, undefined);
      },
    };
  }

  /** Calls `ready` each time the environment becomes ready again. */
  private onReady(environmentId: string, ready: () => void): () => void {
    let was = connection.environment(environmentId)?.phase === "ready";
    return connection.onDidChange(() => {
      const now = connection.environment(environmentId)?.phase === "ready";
      if (now && !was) ready();
      was = now;
    });
  }

  /** Puts the keyboard back in the reply box once its reply is answered, if it was there at the Send: a locked box lets go of it. */
  private followReply(input: TurnsInput): () => void {
    // The lock itself, which a tab restored before its row is known has too.
    let was = items.replying(input);
    let held = false;
    return items.subscribe(() => {
      const now = items.replying(input);
      if (now === was) return;
      was = now;
      if (now) held = this.box.contains(document.activeElement);
      else if (held)
        // The box is unlocked as its view renders.
        requestAnimationFrame(() => {
          if (document.activeElement === document.body)
            this.box.querySelector<HTMLElement>('[contenteditable="true"]')?.focus();
        });
    });
  }

  /** The author's line: icon, name, a link where it opens something, and local time. */
  private authorContent(doc: Document, input: TurnsInput, turn: ExtensionTurn) {
    const author = authorOf(input.environmentId, turn.author);
    const time = turnTime(turn.at, new Date());
    return {
      label: `${author.name}, ${time}`,
      shows: JSON.stringify([author.icon, author.name, author.open === null, time]),
      draw: () => {
        const name = doc.createElement(author.open === null ? "span" : "button");
        name.className = "pult-turn-name";
        name.textContent = author.name;
        name.addEventListener("click", () => {
          author.open?.().catch(async (error: unknown) => {
            (await getService(INotificationService)).error(
              `Pult could not open ${author.name}: ${String(error)}`,
            );
          });
        });
        const at = doc.createElement("time");
        at.dateTime = turn.at;
        at.textContent = time;
        return [iconElement(doc, author.icon), name, doc.createTextNode("·"), at];
      },
    };
  }

  /** The row's status, after the last turn while the row is on Settled. */
  private statusContent(doc: Document, input: TurnsInput) {
    const row = input.row()?.row;
    if (row?.shelf !== "settled") return null;
    const { icon, label, time } = row.status;
    const text = time === undefined ? label : `${label} ${turnTime(time.at, new Date())}`;
    return {
      shows: JSON.stringify([icon, text]),
      draw: () => [iconElement(doc, { codicon: icon }), doc.createTextNode(text)],
    };
  }

  /** Mounts the input's reply box, kept while its draft is the same; none, or no input, unmounts it. */
  private mountBox(view: Awaited<ReturnType<typeof threadView>>, input: TurnsInput | undefined) {
    const box = input === undefined ? null : replyBox(input);
    if (box?.key === this.mounted?.key) return;
    this.mounted?.dispose();
    this.mounted = undefined;
    if (box === null) return;
    const host = document.createElement("div");
    host.className = "pult-turns-box-view";
    this.box.replaceChildren(host);
    const stopHeight = followComposerHeight(host, (height) => {
      this.box.style.height = `${height}px`;
    });
    // Its draft becomes no thread, so it is never promoted.
    const mounted: MountedView = view.mountComposer(host, box.target, () => {}, box.options);
    this.mounted = {
      key: box.key,
      dispose: () => {
        stopHeight();
        // After the commit that let it go, as the composer strip's (`src/composer/`).
        queueMicrotask(() => {
          mounted.dispose();
          host.remove();
        });
      },
    };
  }

  override dispose(): void {
    this.sizes.disconnect();
    super.dispose();
  }
}

/** The page's pane and its serialiser, so a working set restores its tab. Registered before the workbench starts. */
export function registerTurns(): void {
  registerEditorPane(TURNS_PANE_ID, "Pult Turns", TurnsPane, [TurnsInput]);
  registerEditorSerializer(
    TURNS_PANE_ID,
    class implements IEditorSerializer {
      canSerialize(): boolean {
        return true;
      }
      serialize(editor: TurnsInput): string {
        return JSON.stringify(editor.saved());
      }
      deserialize(_: IInstantiationService, serialized: string): EditorInput {
        return new TurnsInput(JSON.parse(serialized) as SavedTurns);
      }
    },
  );
}
