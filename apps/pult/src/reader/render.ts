// A project's HTML file as its reader shows it (`src/reader/pane.ts`): the
// page with its own CSS and inline images, in a frame of its own, with no
// script run and nothing fetched or navigated to. The buffer is parsed here,
// in JavaScript, and the frame's document built node by node from the tree,
// so the browser never parses the page's markup nor sees a URL of it. A
// Markdown file is parsed to the same tree (`markdown.ts`) and built the same.
// An image a file path names is read by the shell (`images.ts`) and put in the
// page as a `data:` URL; one that is not shows its alt text and why. A
// Markdown file's inline code naming a file a click would open is drawn as the
// thread view's file chip (`chips`), whose click the pane handles, and so
// is a frontmatter ref naming one (`frontmatter.ts`).
import { parse, parseFragment, type DefaultTreeAdapterTypes } from "parse5";

import { markdownTree, type SourceLocation, turnsTree } from "./markdown.ts";
import { type Passage, selectedPassage, type SourceText } from "./selection.ts";

type Node = DefaultTreeAdapterTypes.ChildNode;

/**
 * The frame document's policy, set before any of the page is in it: inline
 * styles, and images, fonts and media from `data:` URLs, and nothing else;
 * remote styles, fonts, images and CSS `url()`s are refused before any
 * request. The sandbox (`createReaderFrame`) runs no script.
 */
const FRAME_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:";

/** Elements left out with their contents: scripts, a base URL, loaders and nested documents, and inert templates. */
const DROPPED = new Set([
  "script",
  "base",
  "link",
  "iframe",
  "frame",
  "frameset",
  "fencedframe",
  "portal",
  "object",
  "embed",
  "applet",
  "template",
]);

/** Attributes holding a URL the browser would load or navigate to, kept only as a `data:` URL or a fragment of the page. */
const URL_ATTRIBUTES = new Set([
  "src",
  "srcset",
  "href",
  "poster",
  "data",
  "action",
  "formaction",
  "background",
  "codebase",
  "archive",
  "longdesc",
  "lowsrc",
  "dynsrc",
  "manifest",
  "icon",
  "ping",
  "srcdoc",
]);

/** A script element's types that run: none, a module, or a JavaScript MIME type (the MIME Sniffing Standard's). */
const SCRIPT_TYPE =
  /^(?:|module|(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/javascript1\.[0-5]|text\/(?:jscript|livescript))$/i;

/** A URL attribute's value as the URL parser reads it: no tab or newline anywhere, no leading space or control character. */
const urlText = (value: string) =>
  value
    .replace(/[\t\n\r]/g, "")
    .replace(/^[\u0000- ]+/, "")
    .toLowerCase();

/**
 * The attribute's value as the frame gets it, or none to leave it out: no
 * event handler; a URL only as `data:` or a fragment of the page, but a
 * link's target, which stays a link, for its look, pointing at the page's
 * top, so no menu, preconnect or default action of the browser's leaves it:
 * its address goes beside it (`LINK`), for the pane to open and copy.
 */
function kept(element: string, name: string, value: string): string | undefined {
  if (name.startsWith("on")) return undefined;
  // The pane opens the file a chip names and copies its text; only a chip the shell drew has them (`chip`).
  if (name === "data-pult-file" || name === "data-pult-text" || name === TURN || name === LINK)
    return undefined;
  if (!URL_ATTRIBUTES.has(name)) return value;
  if (name === "ping" || name === "srcdoc") return undefined;
  const url = urlText(value);
  if (url.startsWith("#")) return value;
  if (name === "href" && (element === "a" || element === "area")) return "#";
  return url.startsWith("data:") ? value : undefined;
}

/** An image a file path names as the page gets it: its bytes as a `data:` URL, or why it is not shown. */
export type ImageShown = { readonly url: string } | { readonly refused: string };

const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";

/** Each `img` element's `src` under `nodes`, as written. */
function imageSources(nodes: readonly Node[], sources: Set<string>): void {
  for (const node of nodes) {
    if (!("tagName" in node)) continue;
    if (node.tagName === "img" && node.namespaceURI === HTML_NAMESPACE) {
      const src = node.attrs.find((attr) => attr.name === "src" && attr.namespace === undefined);
      if (src !== undefined) sources.add(src.value);
    }
    imageSources(node.childNodes, sources);
  }
}

/**
 * What the page shows for an image's `src`: undefined for one `kept` leaves
 * as it is (`data:`, a fragment, none), a web or other URL refused, and a
 * file path as `read` answers it.
 */
async function imageShown(
  src: string,
  read: ((path: string) => Promise<ImageShown>) | undefined,
): Promise<ImageShown | undefined> {
  const url = urlText(src);
  if (url === "" || url.startsWith("data:") || url.startsWith("#")) return undefined;
  if (/^(?:https?:)?\/\//.test(url)) return { refused: "from the web" };
  if (/^[a-z][a-z\d+.-]*:/.test(url)) return { refused: "not a file" };
  if (read === undefined) return { refused: "not read here" };
  return read(src.replace(/[\t\n\r]/g, "").trim()).catch(() => ({ refused: "could not be read" }));
}

/** The images under `nodes`, each `src` with what it shows. */
async function readImages(
  nodes: readonly Node[],
  read: ((path: string) => Promise<ImageShown>) | undefined,
): Promise<ReadonlyMap<string, ImageShown>> {
  const sources = new Set<string>();
  imageSources(nodes, sources);
  const shown = await Promise.all(
    [...sources].map(async (src) => [src, await imageShown(src, read)] as const),
  );
  return new Map(shown.flatMap(([src, image]) => (image === undefined ? [] : [[src, image]])));
}

/** An image not shown: its alt text, else its `src`, and a muted "not shown" with the reason, in the page's own type. */
function unshownImage(doc: Document, alt: string, src: string, reason: string): HTMLElement {
  const element = doc.createElement("span");
  element.className = "pult-reader-unshown-image";
  element.title = src;
  element.append(alt.trim() === "" ? src : alt, " ");
  const note = doc.createElement("span");
  note.style.opacity = "0.6";
  note.style.fontSize = "0.85em";
  note.textContent = `not shown · ${reason}`;
  element.append(note);
  return element;
}

/** A Markdown file's inline code spans' text (`markdown.ts` marks them) and its frontmatter refs' (`frontmatter.ts`), each once. */
function inlineCodes(nodes: readonly Node[], codes: Set<string>, refs: Set<string>): void {
  for (const node of nodes) {
    if (!("tagName" in node)) continue;
    const text = inlineCodeText(node);
    const ref = text === undefined ? refText(node) : undefined;
    if (text !== undefined) codes.add(text.value);
    else if (ref !== undefined) refs.add(ref.value);
    else inlineCodes(node.childNodes, codes, refs);
  }
}

/** The text of a Markdown file's frontmatter ref, none for another element. */
function refText(node: DefaultTreeAdapterTypes.Element) {
  if (!node.attrs.some((attr) => attr.name === "data-pult-ref")) return undefined;
  const [text] = node.childNodes;
  return node.childNodes.length === 1 && text?.nodeName === "#text"
    ? (text as DefaultTreeAdapterTypes.TextNode)
    : undefined;
}

/** The text of an inline code span of a Markdown file, none for another element. */
function inlineCodeText(node: DefaultTreeAdapterTypes.Element) {
  if (node.tagName !== "code" || !node.attrs.some((attr) => attr.name === "data-pult-inline-code"))
    return undefined;
  const [text] = node.childNodes;
  return node.childNodes.length === 1 && text?.nodeName === "#text"
    ? (text as DefaultTreeAdapterTypes.TextNode)
    : undefined;
}

/**
 * The chip `markup` draws, built by the page's rules, in place of the inline
 * code or ref `text`: `data-pult-file` the file it opens, for the pane's
 * click, `data-pult-text` the code or ref as written, which its menu copies,
 * and its label, the `context-chip-label` slot's text, placed where the code
 * or ref was.
 */
function chip(
  doc: Document,
  { markup, file }: Chip,
  text: DefaultTreeAdapterTypes.TextNode,
  built: Built,
): DocumentFragment {
  const fragment = doc.createDocumentFragment();
  build(doc, fragment, parseFragment(markup).childNodes, built);
  const root = fragment.firstElementChild;
  if (root === null) return fragment;
  root.setAttribute("data-pult-file", file);
  root.setAttribute("data-pult-text", text.value);
  const label = root.querySelector('[data-slot="context-chip-label"]')?.firstChild;
  const at = text.sourceCodeLocation;
  if (label?.nodeType === doc.TEXT_NODE && at)
    built.origins.set(label as Text, built.origin(at, (label as Text).data));
  return fragment;
}

/** A file chip's markup, and the file its click opens (`data-pult-file`). */
export interface Chip {
  readonly markup: string;
  readonly file: string;
}

/** A Markdown file's inline code spans and frontmatter refs to draw as file chips: of their texts, the chips of those drawn. */
export type Chips = (
  codes: ReadonlyArray<string>,
  refs: ReadonlyArray<string>,
) => { readonly codes: ReadonlyMap<string, Chip>; readonly refs: ReadonlyMap<string, Chip> };

const NO_CHIPS = { codes: new Map<string, Chip>(), refs: new Map<string, Chip>() };

/** What a document's nodes are built by. */
interface BuiltDocument {
  /** It shares its page with others (a turn): its stylesheets, which would reach them, are left out. */
  readonly shared?: true;
  /** A Markdown file's inline code and frontmatter refs drawn as file chips, by their text. */
  readonly chips: ReturnType<Chips>;
  /** The page's images a file path or another URL names, by `src`. */
  readonly images: ReadonlyMap<string, ImageShown>;
  /** Where a text node of `value` at `at` came from. */
  readonly origin: (at: SourceLocation, value: string) => SourceText;
}

interface Built extends BuiltDocument {
  scripts: boolean;
  readonly origins: WeakMap<Text, SourceText>;
  /** On a page of turns, the element each turn's nodes are in, built by its own document and ended with its `after`. */
  readonly turns?: ReadonlyMap<
    Node,
    { readonly by: BuiltDocument; readonly index: number; readonly after: Turn["after"] }
  >;
}

/** A Markdown document of a page of turns. */
export interface Turn {
  readonly source: string;
  readonly readImage?: ((path: string) => Promise<ImageShown>) | undefined;
  readonly chips?: Chips | undefined;
  /** The shell's own elements after the turn's text. */
  readonly after: (doc: Document) => ReadonlyArray<globalThis.Node>;
}

/** What would open a turn's element in the top layer, over every other turn, left out of a page of several. */
const TOP_LAYER = new Set([
  "popover",
  "popovertarget",
  "popovertargetaction",
  "command",
  "commandfor",
]);

/** The attribute the shell puts on each turn's element, its index; a turn's own markup never has it (`kept`). */
const TURN = "data-pult-turn";

/** The attribute the shell puts on a link that leaves the page, its address; the page's own markup never has it (`kept`). */
const LINK = "data-pult-link";

/** A link of a page that leaves it, and its address as written. */
export interface PageLink {
  readonly element: globalThis.Element;
  readonly address: string;
}

/** The link that leaves the page which `target`, an event's, is in; none for a fragment's, which the page follows itself. */
export function linkAt(target: EventTarget | null): PageLink | undefined {
  const element = (target as globalThis.Element | null)?.closest?.(`[${LINK}]`);
  return element == null ? undefined : { element, address: element.getAttribute(LINK)! };
}

/** What the document `nodes` are of is built by: its images read and its chips drawn. */
async function builtDocument(
  nodes: readonly Node[],
  origin: BuiltDocument["origin"],
  readImage: ((path: string) => Promise<ImageShown>) | undefined,
  chipsOf: Chips | undefined,
): Promise<BuiltDocument> {
  const images = await readImages(nodes, readImage);
  const codes = new Set<string>();
  const refs = new Set<string>();
  if (chipsOf !== undefined) inlineCodes(nodes, codes, refs);
  const chips = codes.size + refs.size === 0 ? NO_CHIPS : chipsOf!([...codes], [...refs]);
  return { images, chips, origin };
}

/** A page parsed, with what its nodes are built by. */
interface Parsed {
  readonly tree: DefaultTreeAdapterTypes.Document;
  readonly by: BuiltDocument;
  readonly turns?: Built["turns"];
}

/** What a page of turns is built by outside them, where no text has a source. */
const OUTSIDE_TURNS: BuiltDocument = {
  images: new Map(),
  chips: NO_CHIPS,
  origin: () => {
    throw new Error("unreachable: text of a page of turns has a source outside them");
  },
};

/** Where each HTML text node of `source` came from: its text there, as written when it decodes nothing. */
const htmlOrigins = (source: string) => (at: SourceLocation, value: string) => {
  const text = source.slice(at.startOffset, at.endOffset);
  return { line: at.startLine, source: text, literal: text.replace(/\r\n?/g, "\n") === value };
};

function build(doc: Document, parent: ParentNode, nodes: readonly Node[], built: Built): void {
  for (const node of nodes) {
    if (node.nodeName === "#text") {
      const { value, sourceCodeLocation: at } = node as DefaultTreeAdapterTypes.TextNode;
      const text = doc.createTextNode(value);
      if (at) built.origins.set(text, built.origin(at, value));
      parent.append(text);
      continue;
    }
    if (!("tagName" in node)) continue; // comments and the doctype
    const name = node.tagName;
    if (name === "script") {
      const type = node.attrs.find((attr) => attr.name === "type")?.value.trim() ?? "";
      if (SCRIPT_TYPE.test(type)) built.scripts = true;
    }
    if (node.attrs.some((attr) => attr.name.startsWith("on"))) built.scripts = true;
    if (DROPPED.has(name) || (built.shared === true && name === "style")) continue;
    if (name === "meta" && node.attrs.some((attr) => attr.name === "http-equiv")) continue;
    const src =
      name === "img" && node.namespaceURI === HTML_NAMESPACE
        ? node.attrs.find((attr) => attr.name === "src" && attr.namespace === undefined)?.value
        : undefined;
    const code = built.chips.codes.size === 0 ? undefined : inlineCodeText(node);
    const ref = built.chips.refs.size === 0 || code !== undefined ? undefined : refText(node);
    const chipped =
      code !== undefined
        ? built.chips.codes.get(code.value)
        : ref === undefined
          ? undefined
          : built.chips.refs.get(ref.value);
    if (chipped !== undefined) {
      parent.append(chip(doc, chipped, (code ?? ref)!, built));
      continue;
    }
    const image = src === undefined ? undefined : built.images.get(src);
    if (image !== undefined && "refused" in image) {
      const alt = node.attrs.find((attr) => attr.name === "alt")?.value ?? "";
      parent.append(unshownImage(doc, alt, src!, image.refused));
      continue;
    }
    let element: Element;
    try {
      element = doc.createElementNS(node.namespaceURI, name);
    } catch {
      // A name the parser takes and the DOM refuses: its contents, without it.
      build(doc, parent, node.childNodes, built);
      continue;
    }
    for (const attr of node.attrs) {
      if (built.shared === true && TOP_LAYER.has(attr.name)) continue;
      const value =
        image !== undefined && attr.name === "src" && attr.namespace === undefined
          ? image.url
          : kept(name, attr.name, attr.value);
      if (value === undefined) continue;
      if (attr.name === "href" && (name === "a" || name === "area") && value !== attr.value)
        element.setAttribute(LINK, attr.value.replace(/[\t\n\r]/g, "").trim());
      try {
        if (attr.namespace === undefined) element.setAttribute(attr.name, value);
        else
          element.setAttributeNS(
            attr.namespace,
            attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name,
            value,
          );
      } catch {
        // A name the DOM refuses is dropped.
      }
    }
    const turn = built.turns?.get(node);
    if (turn === undefined) build(doc, element, node.childNodes, built);
    else {
      element.setAttribute(TURN, String(turn.index));
      element.setAttribute("role", "article");
      build(doc, element, node.childNodes, { ...built, ...turn.by });
      element.append(...turn.after(doc));
    }
    parent.append(element);
  }
}

/** The frame a reader shows its page in, `show` rendering a revision of the page's text. */
export interface ReaderFrame {
  readonly element: HTMLIFrameElement;
  /**
   * Renders `source`, a page or, `markdown`, a Markdown file, at the
   * reader's scroll position or, `fresh`, at the top; whether the page has
   * scripts, which never run here. Undefined when a later `show` superseded
   * it before it rendered.
   */
  show(
    source: string,
    options?: {
      readonly fresh?: boolean;
      readonly markdown?: boolean;
      /** A Markdown file's code wraps its lines, the chat's setting. */
      readonly wrapCode?: boolean;
      /** Reads an image a file path names, as an `img`'s `src` writes it; without it, none is shown. */
      readonly readImage?: (path: string) => Promise<ImageShown>;
      readonly chips?: Chips;
    },
  ): Promise<{ readonly scripts: boolean } | undefined>;
  /**
   * Renders a page of `turns`, Markdown documents one after another, as `show` renders one. Each
   * reads its own images and draws its own chips, and a selection names the one it is of. True
   * once it rendered, false when a later render superseded it.
   */
  showTurns(
    turns: ReadonlyArray<Turn>,
    options: { readonly fresh?: boolean; readonly wrapCode: boolean },
  ): Promise<boolean>;
  /** The index of the turn `node` is in, on a page of turns. */
  turnOf(node: globalThis.Element): number | undefined;
  /** Scrolls a page of turns to the start of the turn. */
  revealTurn(index: number): void;
  /** The reader's selection in the page shown, with the lines of the source given to `show` it came from. */
  selection(): Passage | undefined;
  /**
   * The source line at the top of the reader's view: the first text there,
   * the line of it showing for a literal one, or for text made of no source
   * the nearest earlier text's; none above any, or before a render.
   */
  topLine(): number | undefined;
  /** Scrolls the page so the text of the source's `line`, else the nearest earlier text, is at the top of the view: the page shown, or the next one rendered while the frame loads. */
  reveal(line: number): void;
  /**
   * Finds `query` in the page shown (`foldedText`), case-insensitive, its
   * whitespace collapsed, and highlights the matches, the current one in
   * colours of its own: the first at or after the current match of the last
   * find while it is still in the page, else the same place in the list as
   * it (the page rendered again), else the selection, else the view's top.
   * `reveal` scrolls the current match into view. None for an empty query.
   */
  find(query: string, options: { readonly colors: FindColors; readonly reveal: boolean }): Found;
  /** Moves the current match `by` one, next or previous, wrapping, and scrolls it into view. */
  findStep(by: 1 | -1): Found;
  /** Takes the find's highlights off the page. */
  clearFind(): void;
}

/** The matches of a find in the page: how many, and the current one's index, -1 for none. */
export interface Found {
  readonly count: number;
  readonly current: number;
}

/** The background colours of a find's matches, as CSS colours. */
export interface FindColors {
  readonly match: string;
  readonly current: string;
}

const FIND_HIGHLIGHT = "pult-find";
const FIND_CURRENT = "pult-find-current";

/** A display that keeps its element in the line of the text around it. */
const INLINE_DISPLAY = /^(?:inline|contents|ruby)/;

/** A character lower-cased where that keeps it one code unit, so a match's place is the page's. */
const foldChar = (char: string) => {
  const lower = char.toLowerCase();
  // A word's final sigma is the same letter as its other sigma, which `Σ` lower-cases to.
  if (lower === "ς") return "σ";
  return lower.length === 1 ? lower : char;
};

/** `query` as a find matches it: lower-cased and its whitespace runs one space. */
const foldQuery = (query: string) => query.replace(/\s+/g, " ").split("").map(foldChar).join("");

/**
 * The page's text as a find reads it: its visible text nodes in document
 * order, lower-cased, each run of whitespace one space, and a space where a
 * line break or a block of the layout separates two texts; each character
 * with the text node and the offsets in it it stands for (a space between
 * two texts, the end of the earlier one).
 */
function foldedText(doc: Document) {
  let text = "";
  const nodes: Text[] = [];
  const node: number[] = [];
  const start: number[] = [];
  const end: number[] = [];
  const view = doc.defaultView!;
  const blocks = new Map<Element, Element | null>();
  const blockOf = (element: Element | null): Element | null => {
    if (element === null) return null;
    const known = blocks.get(element);
    if (known !== undefined) return known;
    const block = INLINE_DISPLAY.test(view.getComputedStyle(element).display)
      ? blockOf(element.parentElement)
      : element;
    blocks.set(element, block);
    return block;
  };
  const separate = () => {
    if (text === "" || text.endsWith(" ")) return;
    const last = text.length - 1;
    text += " ";
    node.push(node[last]!);
    start.push(end[last]!);
    end.push(end[last]!);
  };
  let block: Element | null | undefined;
  const walker = doc.createTreeWalker(
    doc.body ?? doc.documentElement,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
  );
  for (let at = walker.nextNode(); at !== null; at = walker.nextNode()) {
    if (at.nodeType === Node.ELEMENT_NODE) {
      if ((at as Element).localName === "br") separate();
      continue;
    }
    const data = at as Text;
    if (data.parentElement?.checkVisibility({ visibilityProperty: true }) !== true) continue;
    const ownBlock = blockOf(data.parentElement);
    if (block !== undefined && ownBlock !== block) separate();
    block = ownBlock;
    const index = nodes.push(data) - 1;
    for (let offset = 0; offset < data.data.length; offset++) {
      const char = data.data[offset]!;
      if (/\s/.test(char)) {
        if (text === "") continue;
        if (text.endsWith(" ")) {
          if (node[text.length - 1] === index) end[text.length - 1] = offset + 1;
          continue;
        }
        text += " ";
      } else text += foldChar(char);
      node.push(index);
      start.push(offset);
      end.push(offset + 1);
    }
  }
  return { text, nodes, node, start, end };
}

/** The page's rendered text nodes, in document order, each with where it came from, if anywhere. */
function* placedText(doc: Document, origins: WeakMap<Text, SourceText>) {
  const walker = doc.createTreeWalker(doc.body ?? doc.documentElement, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node as Text;
    if (text.data.trim() === "" || text.parentElement?.checkVisibility() !== true) continue;
    yield { text, origin: origins.get(text) };
  }
}

const LINE_BREAK = /\r\n?|\n/g;

/** Where each line of a text node's data starts. */
const lineStarts = (data: string) => [
  0,
  ...[...data.matchAll(LINE_BREAK)].map((m) => m.index + m[0].length),
];

/** The box of the text node's characters from `from` to `to`. */
function boxOf(text: Text, from: number, to: number): DOMRect {
  const range = text.ownerDocument.createRange();
  range.setStart(text, from);
  range.setEnd(text, to);
  return range.getBoundingClientRect();
}

/** The stylesheet of a find's highlights in each document it highlighted, which outlives a render's root. */
const findSheets = new WeakMap<Document, CSSStyleSheet>();

/**
 * A frame for a page, to be attached before its first `show`: sandboxed with
 * no script allowed and the shell's origin, so the shell reads and builds its
 * document; its policy refuses every request but `data:` URLs; a link's
 * click, a form's submit and a drop never navigate it, and a link to a
 * fragment of the page scrolls to it.
 */
export function createReaderFrame(options?: {
  /** Each document the frame loads, guarded already, for the reader's own listeners on it. */
  readonly onDocument?: (doc: Document) => void;
  /** Each render into the frame's document, whose root it replaces. */
  readonly onRendered?: (doc: Document) => void;
}): ReaderFrame {
  const element = document.createElement("iframe");
  element.className = "pult-reader-frame";
  element.setAttribute("sandbox", "allow-same-origin");
  element.setAttribute("referrerpolicy", "no-referrer");
  element.setAttribute("allow", "");
  let current: Document | undefined;
  let loading: Array<(doc: Document) => void> = [];
  let latest = 0;
  /** The last render: its source, for `reveal` (none for a page of turns), and the same render again. */
  let last: { readonly source: string | undefined; readonly again: () => unknown } | undefined;
  // Renders still parsing, not yet in a document.
  let rendering = 0;
  // Where the reader is in the page, kept across the document's reloads.
  let position = { top: 0, left: 0 };
  let shown: Document | undefined;
  const origins = new WeakMap<Text, SourceText>();
  // A line to bring the page shown to once it renders.
  let revealing: number | undefined;
  // The page's text as a find reads it, for the root it was read from.
  let folded: { root: Element; text: ReturnType<typeof foldedText> } | undefined;
  // The last find's matches in the page shown, the root they are in, and the current one's index.
  let finding: { root: Element; matches: Range[]; current: number } | undefined;

  /** The current match, highlighted, and scrolled into view when it is not in it. */
  const showCurrent = (reveal: boolean): Found => {
    const doc = shown!;
    const view = doc.defaultView!;
    const { matches, current } = finding!;
    const highlight = new view.Highlight();
    for (const match of matches) highlight.add(match);
    view.CSS.highlights.set(FIND_HIGHLIGHT, highlight);
    const match = matches[current];
    if (match === undefined) view.CSS.highlights.delete(FIND_CURRENT);
    else {
      const currentHighlight = new view.Highlight(match);
      currentHighlight.priority = 1;
      view.CSS.highlights.set(FIND_CURRENT, currentHighlight);
    }
    // Each box that scrolls around the match, innermost first, the page last, brings it to its middle when it shows it not whole.
    for (
      let box = reveal ? (match?.startContainer.parentElement ?? null) : null;
      box !== null;
      box = box.parentElement
    ) {
      const page = box === doc.scrollingElement;
      const style = view.getComputedStyle(box);
      if (!page && !/auto|scroll/.test(style.overflowX + style.overflowY)) continue;
      const shown = page
        ? { top: 0, left: 0, bottom: view.innerHeight, right: view.innerWidth }
        : box.getBoundingClientRect();
      const at = match!.getBoundingClientRect();
      if (at.top < shown.top || at.bottom > shown.bottom)
        box.scrollTop += (at.top + at.bottom - shown.top - shown.bottom) / 2;
      if (at.left < shown.left || at.right > shown.right)
        box.scrollLeft += (at.left + at.right - shown.left - shown.right) / 2;
    }
    return { count: matches.length, current };
  };

  /** Brings the page shown to the line `reveal` asked for. */
  const revealShown = () => {
    const line = revealing!;
    revealing = undefined;
    let target: { text: Text; offset: number; line: number } | undefined;
    // A line of markup with no text of its own (a fence, `$$`, a tag) opens the text right after it.
    let covered = false;
    let next: Text | undefined;
    for (const { text, origin } of placedText(shown!, origins)) {
      if (origin === undefined) continue;
      const end = origin.line + (origin.source.match(LINE_BREAK)?.length ?? 0);
      covered ||= origin.line <= line && line <= end;
      if (origin.line === line + 1) next ??= text;
      if (origin.line > line || origin.line <= (target?.line ?? -1)) continue;
      const starts = origin.literal ? lineStarts(text.data) : [0];
      const offset = starts[Math.min(line - origin.line, starts.length - 1)]!;
      target = { text, offset, line: origin.line };
    }
    const written = last?.source?.split(LINE_BREAK)[line - 1]?.trim() ?? "";
    if (!covered && written !== "" && next !== undefined)
      target = { text: next, offset: 0, line: line + 1 };
    const scroller = shown!.scrollingElement;
    if (target === undefined || scroller === null) return;
    const { text, offset } = target;
    scroller.scrollTop =
      boxOf(text, offset, Math.min(offset + 1, text.length)).top + scroller.scrollTop;
    position = { top: scroller.scrollTop, left: scroller.scrollLeft };
  };

  // Each load of the frame's document is guarded and followed for the
  // reader's place: its first, and any the browser makes again, as for a
  // frame taken out of the page and put back (the workbench detaches a
  // hidden pane), which shows the page again where the reader was.
  element.addEventListener("load", () => {
    const doc = element.contentDocument;
    if (doc === null || !doc.URL.startsWith("about:srcdoc")) return;
    guard(doc, element);
    options?.onDocument?.(doc);
    // The page's scrollbar shows while it scrolls and 650 ms after, as the
    // thread view's does (`view/ThreadView.tsx`); Chromium draws the page's
    // scrollbar by the body's style, so the body carries the attribute.
    let idle: ReturnType<typeof setTimeout> | undefined;
    doc.addEventListener("scroll", () => {
      const scroller = doc.scrollingElement;
      if (scroller !== null) position = { top: scroller.scrollTop, left: scroller.scrollLeft };
      const body = doc.body;
      if (body === null) return;
      body.setAttribute("data-pult-scrolling", "");
      clearTimeout(idle);
      idle = setTimeout(() => body.removeAttribute("data-pult-scrolling"), 650);
    });
    current = doc;
    const waiting = loading;
    loading = [];
    for (const resolve of waiting) resolve(doc);
    // A render under way lands in this document, and whoever asked for it is told so.
    if (waiting.length === 0 && rendering === 0 && last !== undefined) void last.again();
  });

  /** The frame's document once loaded, waited for while the browser loads it (again). */
  const frameDocument = (): Promise<Document> =>
    current !== undefined && current === element.contentDocument
      ? Promise.resolve(current)
      : new Promise((resolve) => loading.push(resolve));
  // A `srcdoc` document is in no-quirks mode whatever its doctype, so every page renders in it.
  // Its base URL would be the shell's: its own makes a fragment the page's, and no other relative URL resolves.
  element.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}"><base href="about:srcdoc">`;

  /** Renders the page `parse` gives, unless a later render superseded it. */
  const render = async (
    source: string | undefined,
    fresh: boolean,
    parse: () => Promise<Parsed>,
  ): Promise<{ readonly scripts: boolean } | undefined> => {
    const revision = ++latest;
    last = { source, again: () => render(source, false, parse) };
    rendering++;
    let parsed: Parsed;
    let doc: Document;
    try {
      parsed = await parse();
      doc = await frameDocument();
    } finally {
      rendering--;
    }
    if (revision !== latest) return undefined;
    const { tree, by, turns } = parsed;
    const built: Built = {
      ...by,
      scripts: false,
      origins,
      ...(turns === undefined ? {} : { turns }),
    };
    const html = tree.childNodes.find((node) => "tagName" in node && node.tagName === "html");
    if (html === undefined || !("tagName" in html)) return built;
    const root = doc.createElement("html");
    if (html.attrs.some((attr) => attr.name.startsWith("on"))) built.scripts = true;
    for (const attr of html.attrs) {
      const value = kept("html", attr.name, attr.value);
      if (value !== undefined) root.setAttribute(attr.name, value);
    }
    build(doc, root, html.childNodes, built);
    // The policy's and the base URL's elements lead the page's head, where the frame's parser applied them.
    const head = root.querySelector(":scope > head");
    head?.prepend(...doc.head.querySelectorAll(":scope > meta[http-equiv], :scope > base"));
    const scroller = doc.scrollingElement;
    if (fresh) position = { top: 0, left: 0 };
    else if (doc === shown && scroller !== null)
      position = { top: scroller.scrollTop, left: scroller.scrollLeft };
    shown = doc;
    const { top, left } = position;
    doc.replaceChild(root, doc.documentElement);
    doc.scrollingElement?.scrollTo(left, top);
    if (revealing !== undefined) revealShown();
    options?.onRendered?.(doc);
    return built;
  };

  return {
    element,
    show(source, shows) {
      return render(source, shows?.fresh === true, async () => {
        const markdown = shows?.markdown === true;
        const { tree, origin } = markdown
          ? await markdownTree(source, element, shows.wrapCode === true)
          : {
              tree: parse(source, { scriptingEnabled: false, sourceCodeLocationInfo: true }),
              origin: htmlOrigins(source),
            };
        const chips = markdown ? shows.chips : undefined;
        return { tree, by: await builtDocument(tree.childNodes, origin, shows?.readImage, chips) };
      });
    },
    async showTurns(turns, { fresh = false, wrapCode }) {
      const shown = await render(undefined, fresh, async () => {
        const page = await turnsTree(
          turns.map((turn) => turn.source),
          element,
          wrapCode,
        );
        const built = await Promise.all(
          turns.map(async ({ readImage, chips, after }, index) => {
            const { element: root, origin } = page.turns[index]!;
            const placed: BuiltDocument["origin"] = (at, value) => ({
              ...origin(at, value),
              document: index,
            });
            return [
              root,
              {
                by: {
                  ...(await builtDocument([root], placed, readImage, chips)),
                  shared: true as const,
                },
                index,
                after,
              },
            ] as const;
          }),
        );
        return { tree: page.tree, by: OUTSIDE_TURNS, turns: new Map(built) };
      });
      return shown !== undefined;
    },
    turnOf(node) {
      const turn = node.closest(`[${TURN}]`)?.getAttribute(TURN);
      return turn == null ? undefined : Number(turn);
    },
    revealTurn(index) {
      const turn = shown?.querySelector(`[${TURN}="${index}"]`);
      const scroller = shown?.scrollingElement;
      if (turn == null || scroller == null) return;
      scroller.scrollTop += turn.getBoundingClientRect().top;
      position = { top: scroller.scrollTop, left: scroller.scrollLeft };
    },
    selection() {
      return shown === undefined || shown !== element.contentDocument
        ? undefined
        : selectedPassage(shown, origins);
    },
    topLine() {
      if (shown === undefined || shown !== element.contentDocument) return undefined;
      let earlier: number | undefined;
      for (const { text, origin } of placedText(shown, origins)) {
        const box = boxOf(text, 0, text.length);
        if (box.bottom <= 0) {
          earlier = origin?.line ?? earlier;
          continue;
        }
        // Text below the whole view leaves it to what came before, generated content filling it.
        if (origin === undefined || box.top >= (shown.defaultView?.innerHeight ?? Infinity))
          return earlier;
        if (!origin.literal) return origin.line;
        const starts = lineStarts(text.data);
        const showing = starts.findIndex((start, index) => {
          const end = index + 1 < starts.length ? starts[index + 1]! - 1 : text.length;
          return boxOf(text, start, Math.max(start, end)).bottom > 0;
        });
        return origin.line + Math.max(showing, 0);
      }
      return earlier;
    },
    reveal(line) {
      // A frame the workbench has just put in the page loads and renders again first.
      revealing = line;
      if (shown !== undefined && shown === element.contentDocument) revealShown();
    },
    find(query, { colors, reveal }) {
      const doc = shown;
      if (doc === undefined || doc !== element.contentDocument) return { count: 0, current: -1 };
      const view = doc.defaultView!;
      const sheet = findSheets.get(doc) ?? new view.CSSStyleSheet();
      if (!findSheets.has(doc)) {
        findSheets.set(doc, sheet);
        doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
      }
      sheet.replaceSync(
        `::highlight(${FIND_HIGHLIGHT}) { background-color: ${colors.match}; } ::highlight(${FIND_CURRENT}) { background-color: ${colors.current}; }`,
      );
      const needle = foldQuery(query);
      const root = doc.documentElement;
      if (folded?.root !== root) folded = { root, text: foldedText(doc) };
      const { text, nodes, node, start, end } = folded.text;
      const matches: Range[] = [];
      for (
        let at = needle === "" ? -1 : text.indexOf(needle);
        at !== -1;
        at = text.indexOf(needle, at + needle.length)
      ) {
        const last = at + needle.length - 1;
        const range = doc.createRange();
        range.setStart(nodes[node[at]!]!, start[at]!);
        range.setEnd(nodes[node[last]!]!, end[last]!);
        matches.push(range);
      }
      const previous = finding;
      const was = previous?.matches[previous.current];
      const selection = doc.getSelection();
      // A render replaces the root, which collapses the last matches onto the document.
      const anchor =
        was !== undefined && previous!.root === root
          ? was
          : previous !== undefined
            ? undefined
            : selection !== null && selection.rangeCount > 0 && !selection.isCollapsed
              ? selection.getRangeAt(0)
              : undefined;
      let current: number;
      if (anchor !== undefined)
        current = matches.findIndex(
          (match) => match.compareBoundaryPoints(Range.START_TO_START, anchor) >= 0,
        );
      else if (previous !== undefined && previous.current >= 0)
        current = Math.min(previous.current, matches.length - 1);
      else current = matches.findIndex((match) => match.getBoundingClientRect().bottom > 0);
      if (current === -1) current = matches.length === 0 ? -1 : 0;
      finding = { root, matches, current };
      return showCurrent(reveal);
    },
    findStep(by) {
      if (
        finding === undefined ||
        shown !== element.contentDocument ||
        finding.matches.length === 0
      )
        return { count: finding?.matches.length ?? 0, current: finding?.current ?? -1 };
      const count = finding.matches.length;
      finding.current = (finding.current + by + count) % count;
      return showCurrent(true);
    },
    clearFind() {
      finding = undefined;
      const view = shown?.defaultView;
      view?.CSS.highlights.delete(FIND_HIGHLIGHT);
      view?.CSS.highlights.delete(FIND_CURRENT);
    },
  };
}

/**
 * The page's own ways to leave it turned off on its document, which outlives
 * each `show`: a link's activation (a fragment's scrolls to it), a form's
 * submit and a drop; and the shell's keyboard shortcuts, a chord or a
 * function key, passed to the frame's element, so the workbench's
 * keybindings answer them, but copy, cut and select all, which are the
 * page's.
 */
function guard(doc: Document, element: HTMLIFrameElement): void {
  const stay = (event: Event) => {
    const target = event.target as Element | null;
    // A link drawn by an SVG `use` reaches here as the `use`.
    const link = target?.closest?.("a, area, use");
    if (link === null || link === undefined) return;
    event.preventDefault();
    const href = link.getAttribute("href") ?? "";
    if (event.type !== "click" || !href.startsWith("#")) return;
    let id = href.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch {
      // A malformed escape names the fragment as written.
    }
    // Two turns of a page may name the same fragment, as their footnotes do.
    const own = link.closest(`[${TURN}]`)?.querySelector(`[id="${CSS.escape(id)}"]`);
    (own ?? doc.getElementById(id) ?? doc.getElementsByName(id)[0])?.scrollIntoView();
  };
  doc.addEventListener("click", stay, true);
  doc.addEventListener("auxclick", stay, true);
  doc.addEventListener("submit", (event) => event.preventDefault(), true);
  doc.addEventListener("dragover", (event) => event.preventDefault(), true);
  doc.addEventListener("drop", (event) => event.preventDefault(), true);
  doc.addEventListener("keydown", (event) => {
    const chord = event.metaKey || event.ctrlKey;
    if (!chord && !/^F\d+$/.test(event.key)) return;
    if (chord && !event.altKey && !event.shiftKey && /^[acx]$/i.test(event.key)) return;
    const forwarded = new KeyboardEvent("keydown", {
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      which: event.which,
      location: event.location,
      repeat: event.repeat,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
      bubbles: true,
      cancelable: true,
    } as KeyboardEventInit);
    if (!element.dispatchEvent(forwarded)) event.preventDefault();
  });
}

/** An image the page shows, as the lightbox takes it: its `data:` URL and its alt text, else "image", as a message's image is named. */
export interface LightboxImage {
  readonly src: string;
  readonly name: string;
}

/** The page's own images that may open on a click: those outside a link, which takes the click. */
const OPENS = "img[src]:not(a img)";

/** The images that open: those the page shows, whose `src`, as `kept` reads it, is a `data:` URL. */
const openingImages = (doc: Document) =>
  [...doc.querySelectorAll<HTMLImageElement>(OPENS)].filter((image) =>
    image.src.startsWith("data:"),
  );

/**
 * Calls `open` on a plain click on an image of `doc` that opens
 * (`openingImages`), with every such image of the page in order and the
 * clicked one's index, and shows the zoom cursor over those `OPENS` names, a sheet adopted by the document, which
 * outlives each render, under the page's own rules. A refused image is
 * text, so it never opens; a click while a selection stands is the
 * selection's (Cite's).
 */
export function followImageClicks(
  doc: Document,
  open: (images: readonly LightboxImage[], index: number) => void,
): void {
  const view = doc.defaultView!;
  const sheet = new view.CSSStyleSheet();
  sheet.replaceSync(`:where(${OPENS}) { cursor: zoom-in; }`);
  doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
  doc.addEventListener("click", (event) => {
    const image = event.target as HTMLImageElement | null;
    if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    // A click on an image leaves a selection standing, and a drag's click lands on no image.
    if (doc.getSelection()?.isCollapsed === false || image?.matches?.(OPENS) !== true) return;
    const images = openingImages(doc);
    if (!images.includes(image)) return;
    open(
      images.map((shown) => ({ src: shown.src, name: shown.alt || "image" })),
      images.indexOf(image),
    );
  });
}
