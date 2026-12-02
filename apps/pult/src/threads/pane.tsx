import {
  getService,
  ICommandService,
  type IEditorGroup,
  IInstantiationService,
  INotificationService,
} from "@codingame/monaco-vscode-api";
import {
  type EditorInput,
  EditorInputCapabilities,
  type IEditorSerializer,
  registerEditorPane,
  registerEditorSerializer,
  SimpleEditorInput,
  SimpleEditorPane,
} from "@codingame/monaco-vscode-workbench-service-override/common";
import { ThemeIcon } from "@codingame/monaco-vscode-api/vscode/vs/base/common/themables";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";

import type {
  MountedView,
  MountOptions,
  ThreadViewHost,
  ThreadViewMounts,
} from "../../view/main.tsx";

import { connection } from "../connection/index.ts";
import { DRAFT_ICON_ID } from "../drafts/icon.ts";
import { serverDraft, serverDrafts } from "../drafts/model.ts";
import { detailsCards } from "../details/cards.ts";
import { allowFileDrops } from "../nativeFileDrop.ts";
import { allowNativeScroll } from "../nativeScroll.ts";
import { allowNativeTextMenu } from "../nativeTextMenu.ts";
import { isSettingsTab, type SettingsInput } from "../settings/pane.tsx";
import { DEFAULT_TINT, starMarks, starStillUrl } from "../stars/mark.ts";
import { starById, starStore, starTarget } from "../stars/model.ts";
import { starName } from "../stars/stars.ts";
import { StarContent } from "../stars/tab.tsx";
import { workbenchColorScheme } from "../theme.ts";
import { TurnsInput } from "../turns/input.ts";
import { openThreadFile, registerOpenThreadFileCommand } from "./files.ts";
import { projectIconUri, projectIcons, threadProjectIcon } from "./projectIcon.ts";
import { isSubagent, type ShellProject, type ShellThread, threadStore } from "./store.ts";

const PANE_ID = "pult.shell.threadPane";
/** The draft tab's input type, which its serialiser is registered under; its pane is the thread's. */
const DRAFT_TYPE_ID = "pult.shell.draft";
const DRAFT_ICON = ThemeIcon.fromId(DRAFT_ICON_ID);
/** The Star's tab's input type, the same way. */
const STAR_TYPE_ID = "pult.shell.star";
/** A Star's thread's tab's input type, the same way: a channel's, the id its tabs were saved under before a child's tab was one too. */
const STAR_THREAD_TYPE_ID = "pult.shell.channel";

let started: Promise<ThreadViewMounts> | undefined;
/** The view once it has started, for what the page asks of it synchronously. */
let loaded: ThreadViewMounts | undefined;

/** What a pane shows, in its environment: a thread, or a project's draft of a new thread. */
export type PaneTarget = import("../../view/main.tsx").ViewTarget;

type PromotionListener = (
  draft: { readonly environmentId: string; readonly projectId: string; readonly draft?: string },
  thread: { readonly environmentId: string; readonly threadId: string },
) => void;

const promotionListeners = new Set<PromotionListener>();

/** Called when a project's draft, mounted in a pane or the composer strip, has become a thread on the server; `selection.ts` follows it. */
export function onDidPromoteDraft(listener: PromotionListener): () => void {
  promotionListeners.add(listener);
  return () => promotionListeners.delete(listener);
}

/** Tells `onDidPromoteDraft`'s listeners, as the view mounted for the draft names its thread. */
export const draftPromoted: PromotionListener = (draft, thread) => {
  for (const listener of promotionListeners) listener(draft, thread);
};

/** Where the view's preview browsers go: the shell's preview tabs (`src/preview/tabs.ts`), which hand them over at boot. */
let previewTabs: Pick<ThreadViewHost, "openPreview" | "closeStalePreviews"> = {
  openPreview: () => {},
  closeStalePreviews: () => {},
};

/** Sets where the view's preview browsers go, before the view starts. */
export function setPreviewTabs(
  tabs: Pick<ThreadViewHost, "openPreview" | "closeStalePreviews">,
): void {
  previewTabs = tabs;
}

function run(command: string, ...args: unknown[]): void {
  void getService(ICommandService).then((commands) => commands.executeCommand(command, ...args));
}

/**
 * Upstream's thread view (`view/`, over `apps/web`), loaded with the first pane and
 * started once on the page's connection: its state runtime runs on the
 * connection runtime's services, so the view shares the page's sockets, one
 * per environment, each pane mounting its target's environment.
 * A thread it navigates to is selected in the shell, and so is a draft of a
 * new thread, as its project's draft; a file it would show in its right
 * panel opens as a tab (`files.ts`), and so does a preview browser
 * (`src/preview/`), and its diff is the changes view
 * (`src/changes/`), the Source Control view. A view that fails to load fails with a
 * message the pane shows, and the next pane tries again.
 */
export function threadView() {
  started ??= (async () => {
    const [view, scheme] = await Promise.all([
      import("../../view/main.tsx"),
      workbenchColorScheme(),
    ]);
    loaded = view.startThreadView({
      connection: () => connection.context(),
      openThread: (environmentId, threadId) =>
        run("pult-shell.selectThread", environmentId, threadId),
      openRow: (environmentId, extension, key) =>
        run("pult-shell.openExtensionRow", environmentId, extension, key),
      // A draft the view went to, which it remembered as the project's; or a server's it became or moved.
      openDraft: (environmentId, projectId, draft) =>
        run(
          "pult-shell.newThread",
          environmentId,
          projectId,
          ...(draft === undefined ? [] : [draft]),
        ),
      // A chip's miss is its menu, the view's (`MarkdownFileLink`); any other a notification.
      openFile: (environmentId, threadId, path, line, endLine, showsMiss) =>
        openThreadFile(environmentId, threadId, path, line, endLine).then(async (miss) => {
          if (miss !== undefined && !showsMiss) (await getService(INotificationService)).warn(miss);
          return miss;
        }),
      // The changes view (`src/changes/`): the Source Control view narrowed to the thread's checkout.
      openChanges: (environmentId, threadId) =>
        run("pult-shell.showChanges", environmentId, threadId),
      // The preview browsers are the shell's tabs (`src/preview/`).
      openPreview: (environmentId, threadId, tabId, options) =>
        previewTabs.openPreview(environmentId, threadId, tabId, options),
      closeStalePreviews: (environmentId, threadId, liveTabIds) =>
        previewTabs.closeStalePreviews(environmentId, threadId, liveTabIds),
      // A native subagent's work is a runless turn the shell snapshot cannot see; the view's projection can.
      reportActivity: (activity) => threadStore.reportActivity(activity),
      // The details cards over the active thread view (`src/details/`).
      detailsCards,
      // The view's System theme is the workbench theme's light or dark.
      colorScheme: scheme.current,
      onDidChangeColorScheme: scheme.onDidChange,
      // Pult.app's main keeps a hidden window compositing while an agent's capture of a browser runs.
      keepRendering: window.pultDesktop?.keepRendering,
    });
    return loaded;
  })().catch((error: unknown) => {
    started = undefined;
    throw error;
  });
  return started;
}

/**
 * Whether the thread is the one the project's draft creates, as the view
 * knows it before it names the thread to the draft's `onPromoted`; false
 * while no view has started, when no draft is mounted either.
 */
export function draftCreates(
  draft: Extract<PaneTarget, { kind: "draft" }>,
  environmentId: string,
  threadId: string,
): boolean {
  return loaded?.draftCreates(draft, environmentId, threadId) ?? false;
}

/**
 * The thread's turns and composer, or the project's draft, while the page
 * holds its environment. Mounted again when the page takes up or lets go of
 * that environment, or `generation` changes, and not when only `target`
 * does, which is a draft's promotion: the view mounted for the draft becomes
 * the new thread's, at once if it has not gone there itself yet
 * (`MountedView.follow`). What `barEntries` renders joins the view's
 * composer bar (a Star's place, `src/stars/tab.tsx`); a thread's place is its
 * details' Thread and Changes shelves (`src/details/`); `options` are the
 * caller's additions to the view, read as it mounts (a Star's fold, its
 * placeholder, its draft without upstream's hero, `src/stars/tab.tsx`).
 */
export function ThreadContent({
  target,
  generation,
  onPromoted,
  options,
  barEntries,
}: {
  target: PaneTarget;
  generation: number;
  onPromoted: (environmentId: string, threadId: string) => void;
  options?: MountOptions;
  barEntries?: (bar: HTMLElement) => ReactNode;
}) {
  const environmentId = useSyncExternalStore(
    (listener) => connection.onDidChange(listener),
    () => connection.environment(target.environmentId)?.environmentId,
  );
  const element = useRef<HTMLDivElement>(null);
  const [failure, setFailure] = useState<string>();
  const [bar, setBar] = useState<HTMLElement>();
  const latest = useRef({ target, onPromoted, options });
  // oxlint-disable-next-line react/refs -- the view's callbacks read the latest props without remounting it.
  latest.current = { target, onPromoted, options };
  const mounted = useRef<MountedView>(undefined);
  useEffect(() => {
    const host = element.current;
    if (environmentId === undefined || host === null) return;
    let view: MountedView | undefined;
    let disposed = false;
    threadView().then(
      (mounts) => {
        if (disposed) return;
        const shown = latest.current.target;
        const options = latest.current.options ?? {};
        view =
          shown.kind === "thread"
            ? mounts.mount(host, environmentId, shown.threadId, options)
            : mounts.mountDraft(
                host,
                shown,
                (promotedIn, threadId) => latest.current.onPromoted(promotedIn, threadId),
                options,
              );
        mounted.current = view;
        setBar(view.bar);
      },
      (error: unknown) => {
        console.error("[pult-shell] the thread view did not start", error);
        if (!disposed) setFailure(error instanceof Error ? error.message : String(error));
      },
    );
    return () => {
      disposed = true;
      setBar(undefined);
      // The view is a React root of its own, which cannot unmount while this one renders.
      const shown = view;
      if (mounted.current === shown) mounted.current = undefined;
      if (shown !== undefined) queueMicrotask(() => shown.dispose());
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new generation remounts the view.
  }, [environmentId, generation]);
  // The thread a draft's view became, which the caller may learn of before the view goes there.
  const promotedTo = target.kind === "thread" ? target.threadId : undefined;
  useEffect(() => {
    if (environmentId !== undefined && promotedTo !== undefined)
      mounted.current?.follow(environmentId, promotedTo);
  }, [environmentId, promotedTo]);
  if (environmentId === undefined) {
    return (
      <div className="pult-thread-empty">
        Not connected to this thread's environment. Run “Pult: Connect to Environment”.
      </div>
    );
  }
  if (failure !== undefined) return <div className="pult-thread-empty">{failure}</div>;
  return (
    <>
      <div
        ref={element}
        // The view adds its root's class to this element: a class React sets anew on a draft's promotion would drop it, unstyling the thread.
        className="pult-thread-content"
        data-draft={target.kind === "draft" || undefined}
      />
      {bar === undefined || barEntries === undefined ? null : barEntries(bar)}
    </>
  );
}

/**
 * A draft's target in its environment: a server's draft (`draft`) with the
 * tags its thread is created with, its record's as the page last read them,
 * none before.
 */
export function draftTarget(
  environmentId: string,
  projectId: string,
  draft: string | undefined,
): Extract<PaneTarget, { kind: "draft" }> {
  return draft === undefined
    ? { kind: "draft", environmentId, projectId }
    : {
        kind: "draft",
        environmentId,
        projectId,
        draft,
        tags: serverDraft(environmentId, draft)?.tags ?? [],
      };
}

/** How far short of the pane's height a draft's message input stops growing: the composer's own rows and the room above it (`.pult-thread-content[data-draft]`, a size container). */
const DRAFT_INPUT_MAX_HEIGHT = "calc(100cqh - 10rem)";

/** A draft's tab's mount: its message input grows to the pane's height. */
const DRAFT_OPTIONS: MountOptions = { inputMaxHeight: DRAFT_INPUT_MAX_HEIGHT };

/** What a pane shows: its input, and what its draft became, which the tab replacing it shows in the same view. */
interface Shown {
  readonly input: EditorInput;
  promotedTo?: { environmentId: string; threadId: string };
  /** The server's draft the project's own draft became (`MountOptions.draftAdopted`). */
  adoptedTo?: string;
}

/**
 * An editor pane the shell renders itself, registered below VS Code's extension API
 * with the workbench's own `EditorPane` and `EditorInput`. The pane mounts a
 * React root in the element the editor group hands it, and the thread view in
 * it, in-process; the group handles tabs, drag and restore as for any editor. `selection.ts` opens it as the selected
 * thread's or draft's leftmost tab.
 */
class ThreadPane extends SimpleEditorPane {
  static readonly ID = PANE_ID;
  private root: Root | undefined;
  /** The input the view is mounted for, and the thread its draft became, or the server's draft the project's own draft became, which the pane then shows without mounting again. */
  private shown: Shown | undefined;
  private generation = 0;

  constructor(group: IEditorGroup) {
    super(ThreadPane.ID, group);
  }

  initialize(): HTMLElement {
    const element = document.createElement("div");
    element.className = "pult-thread-pane";
    // The view's timeline is a native scroller.
    allowNativeScroll(element);
    // The composer's message has the browser's menu, with its spelling suggestions.
    allowNativeTextMenu(element);
    return element;
  }

  /**
   * Mounts the input's thread or draft. The tab of the thread a draft
   * became, which replaces the draft's (`selection.ts`), keeps the view
   * mounted as it is. A Star's tab mounts what the Star shows, which
   * follows its conversation itself (`StarContent`).
   */
  async renderInput(input: EditorInput) {
    if (
      input instanceof StarInput ||
      (input instanceof StarThreadInput && input.starId !== undefined && input.slug !== null)
    ) {
      this.root?.unmount();
      this.root = createRoot(this.container);
      const shown = { input };
      this.shown = shown;
      this.root.render(
        <StarContent
          starId={input.starId!}
          channel={
            input instanceof StarThreadInput
              ? { environmentId: input.environmentId, slug: input.slug! }
              : undefined
          }
        />,
      );
      return {
        dispose: () => {
          if (this.shown === shown) this.release();
        },
      };
    }
    const target: PaneTarget =
      input instanceof DraftInput
        ? draftTarget(input.environmentId, input.projectId, input.draft)
        : input instanceof ThreadInput || input instanceof StarThreadInput
          ? { kind: "thread", environmentId: input.environmentId, threadId: input.threadId }
          : { kind: "thread", environmentId: "", threadId: "" };
    const promotedTo = this.shown?.promotedTo;
    const adopted =
      (target.kind === "thread" &&
        promotedTo?.threadId === target.threadId &&
        promotedTo.environmentId === target.environmentId) ||
      (target.kind === "draft" &&
        target.draft !== undefined &&
        this.shown?.adoptedTo === target.draft &&
        this.shown.input instanceof DraftInput &&
        this.shown.input.environmentId === target.environmentId);
    if (!adopted || this.root === undefined) {
      this.root?.unmount();
      this.root = createRoot(this.container);
      this.generation += 1;
    }
    const shown: Shown = { input };
    this.shown = shown;
    const render = (shownTarget: PaneTarget) => {
      const promoted = (environmentId: string, threadId: string) => {
        if (this.shown !== shown || shownTarget.kind !== "draft") return;
        shown.promotedTo = { environmentId, threadId };
        draftPromoted(shownTarget, shown.promotedTo);
      };
      this.root?.render(
        <ThreadContent
          target={shownTarget}
          generation={this.generation}
          onPromoted={promoted}
          {...(input instanceof DraftInput
            ? {
                options:
                  input.draft === undefined
                    ? {
                        ...DRAFT_OPTIONS,
                        draftAdopted: (draft) => {
                          if (this.shown === shown) shown.adoptedTo = draft;
                        },
                      }
                    : DRAFT_OPTIONS,
              }
            : {})}
        />,
      );
    };
    render(target);
    // A server's draft's thread is created with its tags as the page reads them, which a tab restored before the read, or an agent's change, makes new: its view mounts again with them.
    let shownTags = JSON.stringify(target.kind === "draft" ? target.tags : undefined);
    const stopFollowing =
      input instanceof DraftInput && input.draft !== undefined
        ? serverDrafts.subscribe(() => {
            if (this.shown !== shown || shown.promotedTo !== undefined) return;
            const next = draftTarget(input.environmentId, input.projectId, input.draft);
            if (JSON.stringify(next.tags) === shownTags) return;
            shownTags = JSON.stringify(next.tags);
            this.generation += 1;
            render(next);
          })
        : () => {};
    return {
      // Disposed as the group clears the input, before the next one renders. A
      // draft become a thread keeps its view for that thread's tab, which
      // replaces it next; it goes if the pane is hidden or shows another input instead.
      dispose: () => {
        stopFollowing();
        if (this.shown === shown && shown.promotedTo === undefined && shown.adoptedTo === undefined)
          this.release();
      },
    };
  }

  protected override createEditor(parent: HTMLElement): void {
    super.createEditor(parent);
    const group = parent.closest<HTMLElement>(".editor-group-container");
    if (group === null) throw new Error("The thread pane is in no editor group's element.");
    // Files dropped on the view attach to its composer, while the view is the group's editor.
    allowFileDrops(group, () => this.group.activeEditorPane === this);
  }

  override setVisible(visible: boolean): void {
    super.setVisible(visible);
    // Hidden with its input cleared: a view kept for a promotion has no tab coming.
    if (!visible && this.input === undefined) this.release();
  }

  override dispose(): void {
    this.release();
    super.dispose();
  }

  private release(): void {
    this.root?.unmount();
    this.root = undefined;
    this.shown = undefined;
  }
}

/** A selection's own leftmost tab: a thread's, a draft's or a Star's. */
export type LeadTab = ThreadInput | DraftInput | StarInput;

/** Whether `editor` is a selection's own leftmost tab. */
export function isLeadTab(editor: unknown): editor is LeadTab {
  return (
    editor instanceof ThreadInput || editor instanceof DraftInput || editor instanceof StarInput
  );
}

/**
 * Whether `editor` is a tab the shell renders: a lead tab, the Settings
 * page (`src/settings/`), a Star's channel's or child's (`StarThreadInput`)
 * or a row's page of turns (`src/turns/`), the last three closing unlike a
 * lead tab. None has a status bar.
 */
export function isShellTab(
  editor: unknown,
): editor is LeadTab | SettingsInput | StarThreadInput | TurnsInput {
  return (
    isLeadTab(editor) ||
    isSettingsTab(editor) ||
    editor instanceof StarThreadInput ||
    editor instanceof TurnsInput
  );
}

/**
 * The selected thread's tab, which carries the thread view's header: the
 * project's icon, the thread's title as its name and the project as its
 * description, shown always (`ForceDescription`), the `pult-thread-tab`
 * class for its look (`src/style.css`). It cannot be closed: it leaves the
 * editor part only when another thread is selected, which swaps the whole
 * part with `force`. It is a singleton: Split Editor skips it and a drag
 * moves it rather than copies it, so a second copy never appears that could
 * not be closed. Its label follows the store, since a tab restored at
 * startup is created before the thread model has loaded the threads.
 */
export class ThreadInput extends SimpleEditorInput {
  private labelKey: string | undefined;
  private labelIcon: URI | undefined;

  constructor(
    readonly environmentId: string,
    readonly threadId: string,
  ) {
    super(undefined);
    this.addCapability(
      EditorInputCapabilities.CannotClose |
        EditorInputCapabilities.Singleton |
        EditorInputCapabilities.ForceDescription,
    );
    this.updateLabel();
    const unsubscribe = threadStore.subscribe(() => this.updateLabel());
    this._register({ dispose: unsubscribe });
    this._register({ dispose: projectIcons.onDidChange(() => this.updateLabel()) });
  }

  private thread(): ShellThread | undefined {
    return threadStore.thread(this.environmentId, this.threadId);
  }

  /** The name is the title; setting it fires the label change that redraws the description, title and icon too. */
  private updateLabel(): void {
    const key = JSON.stringify([this.thread()?.title, this.getDescription(), this.getTitle()]);
    const icon = this.getIcon();
    if (key === this.labelKey && icon === this.labelIcon) return;
    this.labelKey = key;
    this.labelIcon = icon;
    this.setName(this.thread()?.title ?? "Thread");
  }

  /** The project, and for a subagent's thread that it is one. */
  override getDescription(): string {
    const thread = this.thread();
    if (thread === undefined) return "";
    return isSubagent(thread) ? `${thread.projectName} · subagent` : thread.projectName;
  }

  override getTitle(): string {
    const thread = this.thread();
    if (thread === undefined) return "Thread";
    const parent =
      thread.parentId === null
        ? undefined
        : threadStore.thread(thread.environmentId, thread.parentId);
    const lineage =
      isSubagent(thread) && parent !== undefined ? ` (a subagent of ${parent.title})` : "";
    return `${thread.projectName}: ${thread.title}${lineage}`;
  }

  override getIcon(): URI | undefined {
    const thread = this.thread();
    if (thread === undefined) return undefined;
    return projectIconUri(threadProjectIcon(thread));
  }

  override getLabelExtraClasses(): string[] {
    return ["pult-thread-tab"];
  }

  override get typeId(): string {
    return PANE_ID;
  }

  override matches(other: unknown): boolean {
    return (
      other instanceof ThreadInput &&
      other.threadId === this.threadId &&
      other.environmentId === this.environmentId
    );
  }
}

/**
 * The selected draft's tab, a project's new thread: its title, or "New
 * Thread" with none, the draft's icon, the pen its card shows
 * (`DRAFT_ICON`), and the project's name, as the thread tab shows a
 * thread's, in the same pane, which mounts upstream's composer for the
 * draft. Like the thread tab
 * it cannot be closed and is a singleton; when the draft becomes a thread,
 * `selection.ts` replaces it with that thread's tab.
 */
export class DraftInput extends SimpleEditorInput {
  private labelKey: string | undefined;

  /** `draft`: a server's draft's id, its tab named by its title (`pult/decisions`, `thread-drafts`). */
  constructor(
    readonly environmentId: string,
    readonly projectId: string,
    readonly draft?: string,
  ) {
    super(undefined);
    this.addCapability(
      EditorInputCapabilities.CannotClose |
        EditorInputCapabilities.Singleton |
        EditorInputCapabilities.ForceDescription,
    );
    this.updateLabel();
    const unsubscribe = threadStore.subscribe(() => this.updateLabel());
    this._register({ dispose: unsubscribe });
    if (draft !== undefined)
      this._register({ dispose: serverDrafts.subscribe(() => this.updateLabel()) });
  }

  /** The draft's project: a server's draft's as its server names it, wherever it moved since the tab opened. */
  private project(): ShellProject | undefined {
    const projectId =
      (this.draft === undefined
        ? undefined
        : serverDraft(this.environmentId, this.draft)?.projectId) ?? this.projectId;
    return threadStore.project(this.environmentId, projectId);
  }

  /** The tab's name: a server's draft's title, else "New Thread". */
  private draftName(): string {
    return (
      (this.draft === undefined ? undefined : serverDraft(this.environmentId, this.draft)?.title) ||
      "New Thread"
    );
  }

  /** Setting the name fires the label change that redraws the description and title. */
  private updateLabel(): void {
    const key = `${this.project()?.name}\u0000${this.draftName()}`;
    if (key === this.labelKey) return;
    this.labelKey = key;
    this.setName(this.draftName());
  }

  override getDescription(): string {
    return this.project()?.name ?? "";
  }

  override getTitle(): string {
    const project = this.project();
    return project === undefined ? this.draftName() : `${project.name}: ${this.draftName()}`;
  }

  override getIcon(): ThemeIcon {
    return DRAFT_ICON;
  }

  override getLabelExtraClasses(): string[] {
    return ["pult-thread-tab"];
  }

  override get typeId(): string {
    return DRAFT_TYPE_ID;
  }

  override matches(other: unknown): boolean {
    return (
      other instanceof DraftInput &&
      other.projectId === this.projectId &&
      other.draft === this.draft &&
      other.environmentId === this.environmentId
    );
  }
}

/**
 * The selected Star's tab (`src/stars/`), one for the Star whatever thread
 * holds its conversation: its name, "Star" while it has none, with its mark
 * as the icon, in the same pane, which mounts what the Star shows
 * (`StarContent`). Like the thread tab it cannot be closed and is a
 * singleton; its label follows the Star's store, since a tab restored at
 * startup is created before the Stars are read.
 */
export class StarInput extends SimpleEditorInput {
  private labelKey: string | undefined;

  constructor(readonly starId: string) {
    super(undefined);
    this.addCapability(EditorInputCapabilities.CannotClose | EditorInputCapabilities.Singleton);
    this.updateLabel();
    this._register({ dispose: starStore.subscribe(() => this.updateLabel()) });
    this._register({ dispose: starMarks.subscribe(() => this.updateLabel()) });
  }

  private star() {
    return starById(this.starId);
  }

  private markUrl(): string {
    return starStillUrl(this.star() ?? { id: this.starId, tint: DEFAULT_TINT });
  }

  /** Setting the name fires the label change that redraws the title and icon, the icon the still of its mark in its look and the theme (`mark.ts`), whose URL changes only with them. */
  private updateLabel(): void {
    const star = this.star();
    const key = JSON.stringify([star?.name, this.markUrl()]);
    if (key === this.labelKey) return;
    this.labelKey = key;
    this.setName(star === undefined ? "Star" : starName(star));
  }

  override getTitle(): string {
    const star = this.star();
    return star === undefined || starName(star) === "Star"
      ? "Star"
      : `${starName(star)}, your Star`;
  }

  override getIcon(): URI {
    return URI.parse(this.markUrl());
  }

  override getLabelExtraClasses(): string[] {
    return ["pult-thread-tab"];
  }

  override get typeId(): string {
    return STAR_TYPE_ID;
  }

  override matches(other: unknown): boolean {
    return other instanceof StarInput && other.starId === this.starId;
  }
}

/**
 * A thread of a Star's as a tab among the Star's (`src/stars/`): a channel's
 * conversation but the default channel's (the card's channel rows,
 * `pult-shell.openStarChannel`), labelled by its channel's slug, or a child
 * the Star launched (the card's child rows, `pult-shell.openStarChild`),
 * `slug` null, labelled by the thread's title; an ordinary thread's tab, in
 * the same pane, which mounts the thread's view, composer included, its
 * project as its description. Unlike a lead tab it closes and is not kept
 * leftmost; it is a singleton, so a second click shows the one open. A channel tab follows that channel on its home, including its draft
 * while asleep. A child and an older saved tab keep their original thread. Its browsers open beside it (`src/preview/tabs.ts`).
 * A side chat's tab is one too, among its parent's (`openSideChat`, `selection.ts`), `slug` null,
 * its description `side chat` and its tooltip naming its parent; closing it leaves the side chat as it is.
 */
export class StarThreadInput extends SimpleEditorInput {
  private labelKey: string | undefined;
  private labelIcon: URI | undefined;

  constructor(
    readonly environmentId: string,
    private readonly openedThreadId: string,
    readonly slug: string | null,
    readonly starId?: string,
  ) {
    super(undefined);
    this.addCapability(
      EditorInputCapabilities.Singleton | EditorInputCapabilities.ForceDescription,
    );
    this.updateLabel();
    if (starId !== undefined)
      this._register({ dispose: starStore.subscribe(() => this.updateLabel()) });
    this._register({ dispose: threadStore.subscribe(() => this.updateLabel()) });
    this._register({ dispose: projectIcons.onDidChange(() => this.updateLabel()) });
  }

  channelTarget() {
    const star = this.starId === undefined ? undefined : starById(this.starId);
    return star && this.slug !== null
      ? starTarget(star, { environmentId: this.environmentId, slug: this.slug })
      : undefined;
  }

  get threadId(): string {
    if (this.starId === undefined) return this.openedThreadId;
    const target = this.channelTarget();
    return target?.kind === "thread" ? target.threadId : "";
  }

  private thread(): ShellThread | undefined {
    return threadStore.thread(this.environmentId, this.threadId);
  }

  private label(): string {
    return this.slug ?? this.thread()?.title ?? "Thread";
  }

  /** Setting the name fires the label change that redraws the description, title and icon. */
  private updateLabel(): void {
    const key = JSON.stringify([this.label(), this.getDescription(), this.getTitle()]);
    const icon = this.getIcon();
    if (key === this.labelKey && icon === this.labelIcon) return;
    this.labelKey = key;
    this.labelIcon = icon;
    this.setName(this.label());
  }

  override getDescription(): string {
    const thread = this.thread();
    return thread?.sideChat === true ? "side chat" : (thread?.projectName ?? "");
  }

  override getTitle(): string {
    const thread = this.thread();
    if (thread?.sideChat === true) {
      const parent =
        thread.parentId === null
          ? undefined
          : threadStore.thread(thread.environmentId, thread.parentId);
      return parent === undefined ? "Side chat" : `Side chat of ${parent.title}`;
    }
    if (this.slug === null)
      return thread === undefined ? "Thread" : `${thread.projectName}: ${thread.title}`;
    return thread === undefined
      ? `Channel ${this.slug}`
      : `${thread.projectName}: channel ${this.slug}${thread.settled ? ", asleep" : ""}`;
  }

  override getIcon(): URI | undefined {
    const thread = this.thread();
    return thread === undefined ? undefined : projectIconUri(threadProjectIcon(thread));
  }

  override getLabelExtraClasses(): string[] {
    return ["pult-thread-tab"];
  }

  override get typeId(): string {
    return STAR_THREAD_TYPE_ID;
  }

  override matches(other: unknown): boolean {
    return (
      other instanceof StarThreadInput &&
      (this.starId !== undefined
        ? other.starId === this.starId && other.slug === this.slug
        : other.starId === undefined && other.threadId === this.threadId) &&
      other.environmentId === this.environmentId
    );
  }
}

/** A saved tab's identity; one saved before tabs named their environment has none, and is dropped. */
interface SerializedThreadInput {
  readonly environmentId?: string;
  readonly threadId: string;
}

interface SerializedDraftInput {
  readonly environmentId?: string;
  readonly projectId: string;
  readonly draft?: string;
}

interface SerializedStarInput {
  readonly starId: string;
}

/** A Star's thread's tab; one saved as a child's before it was this input, under a type of its own, is dropped. */
interface SerializedStarThreadInput {
  readonly starId?: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly slug: string | null;
}

/** The thread's editor pane and its serialisers, and `pult-shell.openThreadFile`, what the view's file links run (`files.ts`). */
export function registerThreadPane(): void {
  registerEditorPane(PANE_ID, "Pult Thread", ThreadPane, [
    ThreadInput,
    DraftInput,
    StarInput,
    StarThreadInput,
  ]);
  registerOpenThreadFileCommand();
  // Serialisable, so the editor part's saved state and the per-selection working
  // sets (`selection.ts`) restore the thread's, draft's, Star's or a Star's thread's tab with the rest.
  registerEditorSerializer(
    PANE_ID,
    class implements IEditorSerializer {
      canSerialize(): boolean {
        return true;
      }
      serialize(editor: ThreadInput): string {
        return JSON.stringify({
          environmentId: editor.environmentId,
          threadId: editor.threadId,
        } satisfies SerializedThreadInput);
      }
      deserialize(
        instantiation: IInstantiationService,
        serialized: string,
      ): EditorInput | undefined {
        const { environmentId, threadId } = JSON.parse(serialized) as SerializedThreadInput;
        return environmentId === undefined
          ? undefined
          : instantiation.createInstance(ThreadInput, environmentId, threadId);
      }
    },
  );
  registerEditorSerializer(
    DRAFT_TYPE_ID,
    class implements IEditorSerializer {
      canSerialize(): boolean {
        return true;
      }
      serialize(editor: DraftInput): string {
        return JSON.stringify({
          environmentId: editor.environmentId,
          projectId: editor.projectId,
          ...(editor.draft === undefined ? {} : { draft: editor.draft }),
        } satisfies SerializedDraftInput);
      }
      deserialize(
        instantiation: IInstantiationService,
        serialized: string,
      ): EditorInput | undefined {
        const { environmentId, projectId, draft } = JSON.parse(serialized) as SerializedDraftInput;
        return environmentId === undefined
          ? undefined
          : instantiation.createInstance(DraftInput, environmentId, projectId, draft);
      }
    },
  );
  registerEditorSerializer(
    STAR_TYPE_ID,
    class implements IEditorSerializer {
      canSerialize(): boolean {
        return true;
      }
      serialize(editor: StarInput): string {
        return JSON.stringify({ starId: editor.starId } satisfies SerializedStarInput);
      }
      deserialize(
        instantiation: IInstantiationService,
        serialized: string,
      ): EditorInput | undefined {
        const { starId } = JSON.parse(serialized) as SerializedStarInput;
        return instantiation.createInstance(StarInput, starId);
      }
    },
  );
  registerEditorSerializer(
    STAR_THREAD_TYPE_ID,
    class implements IEditorSerializer {
      canSerialize(): boolean {
        return true;
      }
      serialize(editor: StarThreadInput): string {
        return JSON.stringify({
          environmentId: editor.environmentId,
          threadId: editor.threadId,
          slug: editor.slug,
          ...(editor.starId && { starId: editor.starId }),
        } satisfies SerializedStarThreadInput);
      }
      deserialize(
        instantiation: IInstantiationService,
        serialized: string,
      ): EditorInput | undefined {
        const { environmentId, threadId, slug, starId } = JSON.parse(
          serialized,
        ) as SerializedStarThreadInput;
        return instantiation.createInstance(StarThreadInput, environmentId, threadId, slug, starId);
      }
    },
  );
}
