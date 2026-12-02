// Extensions' UI items on the page (`ui.ts`): every held environment whose server config says
// `extensionUi` followed on `extensions.subscribeUi`, resubscribed on each session, its lists
// forgotten while it is not ready; an item's action sent with `extensions.act`, a refusal told
// with the extension's words; a row opened (`pult-shell.openExtensionRow`), its poster selected
// and, among the poster's tabs, its page of turns (`src/turns/`), whose reply box's send goes to
// the extension (`extensions.send`) and leaves the page where it is, or its file, with its reply's
// composer in the strip under it, a composer the extension handles, whose answer opens its thread.
import {
  getService,
  ICommandService,
  IInstantiationService,
  INotificationService,
  StandaloneServices,
} from "@codingame/monaco-vscode-api";
import { Emitter } from "@codingame/monaco-vscode-api/vscode/vs/base/common/event";
import {
  Action2,
  registerAction2,
} from "@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions";
import { IEditorService } from "@codingame/monaco-vscode-api/vscode/vs/workbench/services/editor/common/editorService.service";
import type { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { request, subscribe } from "@t3tools/client-runtime/rpc";
import { type ExtensionChip, type ExtensionPoster, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { MountOptions, ViewTarget } from "../../view/main.tsx";
import { connection } from "../connection/index.ts";
import { followServerConfig } from "../connection/serverConfig.ts";
import { toUriPath } from "../files/paths.ts";
import { pultResource } from "../files/workspace.ts";
import { posterName } from "../panel/poster.ts";
import type { RoutePoster } from "../stars/plugin.ts";
import { starById, starStore } from "../stars/model.ts";
import { StarInput, StarThreadInput } from "../threads/pane.tsx";
import { selectStar, selectThread, selectedStar, selectionTarget } from "../threads/selection.ts";
import { threadStore } from "../threads/store.ts";
import { TurnsInput } from "../turns/input.ts";
import { items } from "./items.ts";
import {
  type PageRow,
  replyLanding,
  replyMountKey,
  rowId,
  type RowName,
  type Transport,
} from "./ui.ts";

function todo(reason: string): never {
  throw new Error(`todo: ${reason}`);
}

const transport: Transport = {
  act: (environmentId, input) =>
    connection.run(environmentId, request(WS_METHODS.extensionsAct, input)),
  send: (environmentId, input) =>
    connection.run(environmentId, request(WS_METHODS.extensionsSend, input)),
};

/** Every held environment's rows, in the environments' order. */
export const extensionRows = {
  get: () => items.rows(),
  subscribe: (listener: () => void) => items.subscribe(listener),
};

export const pendingAction = (page: PageRow) => items.pendingOf(page);

/** Whether the environment's rows are this connect's, the notices' baseline. */
export const rowsAnsweredOn = (environmentId: string) => items.answeredOn(environmentId);

/** The row's action, `value` its input's; a refusal notified, the row drawn as published. */
export async function actOnRow(page: PageRow, action: string, value?: string): Promise<void> {
  const refused = await items.act(transport, page, action, value);
  if (refused === null) return;
  const label = page.row.actions.find((each) => each.id === action)?.label ?? action;
  (await getService(INotificationService)).error(
    `Pult could not ${label.toLowerCase()} “${page.row.title}”: ${refused}`,
  );
}

/** A poster as the page's names read it: a `star-mark` as its Star and channel. */
export const routePoster = (poster: ExtensionPoster): RoutePoster =>
  "thread" in poster
    ? { thread: poster.thread }
    : {
        star: poster.star,
        channel: poster.channel ?? starById(poster.star)?.defaultChannel ?? "main",
      };

/** A row's poster (`routePoster`). */
export const rowPoster = (page: PageRow): RoutePoster => routePoster(page.row.poster);

/** Starts following, after the connection and the thread model. */
export function startExtensionUi(): void {
  const followed = new Map<string, { stopConfig: () => void; stopUi: (() => void) | undefined }>();
  const sync = () => {
    for (const [environmentId, entry] of followed) {
      const environment = connection.environment(environmentId);
      if (environment !== undefined && environment.phase === "ready") continue;
      // Its stream sends the whole set again on the next session.
      items.forget(environmentId);
      if (environment !== undefined) continue;
      entry.stopConfig();
      entry.stopUi?.();
      followed.delete(environmentId);
    }
    for (const { environmentId } of connection.environments) {
      if (followed.has(environmentId)) continue;
      const entry = { stopConfig: () => {}, stopUi: undefined as (() => void) | undefined };
      followed.set(environmentId, entry);
      entry.stopConfig = followServerConfig(environmentId, (config) => {
        if (config.extensionUi !== true || entry.stopUi !== undefined) return;
        entry.stopUi = connection.follow(
          environmentId,
          subscribe(WS_METHODS.extensionsSubscribeUi, {}).pipe(
            Stream.catchCause((cause) =>
              Stream.fromEffect(
                Effect.logError("[pult-shell] the extensions' UI items did not load", cause),
              ).pipe(Stream.drain),
            ),
          ),
          (published) => items.apply(environmentId, published),
        );
      });
    }
    items.reorder();
  };
  connection.onDidChange(sync);
  sync();
}

/**
 * Open the thread a reply landed in (`replyLanding`): a Star's default channel on the Star's tab, which
 * shows its newest conversation, another channel on its tab on this environment, even with another open.
 */
async function openPosterThread(
  poster: RoutePoster,
  environmentId: string,
  threadId: string,
): Promise<void> {
  const landing = replyLanding(poster, "star" in poster ? starById(poster.star) : undefined);
  if (landing.kind === "thread") return selectThread(environmentId, threadId);
  await selectStar(landing.star);
  if (selectedStar() !== landing.star) return;
  const [editors, instantiation] = await Promise.all([
    getService(IEditorService),
    getService(IInstantiationService),
  ]);
  // The Star's tab its selection just showed, or the channel's tab, as its row opens it, following the channel on this environment.
  await editors.openEditor(
    landing.kind === "star"
      ? (editors.editors.find(
          (editor) => editor instanceof StarInput && editor.starId === landing.star,
        ) ?? instantiation.createInstance(StarInput, landing.star))
      : instantiation.createInstance(
          StarThreadInput,
          environmentId,
          threadId,
          landing.slug,
          landing.star,
        ),
    { revealIfOpened: true },
  );
}

/** Opens a poster's thread, or its Star's channel, awake or asleep. */
export const openPoster = (environmentId: string, poster: RoutePoster): Promise<void> =>
  // A channel's tab follows the channel itself (`StarThreadInput`), whatever thread it is opened on.
  openPosterThread(poster, environmentId, "thread" in poster ? poster.thread : "");

/** The row being replied to: its file while its row last opened it, and how many rows were opened, which a new composer is mounted for. */
let replying:
  | {
      readonly environmentId: string;
      readonly extension: string;
      readonly key: string;
      readonly resource: string;
      readonly opened: number;
    }
  | undefined;
let opened = 0;
const onDidChangeReplying = new Emitter<void>();
export const onDidChangeRowReply = onDidChangeReplying.event;

/** Each reply's options, kept so a mount sees the same ones for the same row and target. */
const kept = new Map<string, MountOptions>();

const constant = <Value>(value: Value) => ({ get: () => value, subscribe: () => () => {} });

/** The tags of the draft a row's reply is written in, one per row, under a handled composer or in a reply box. */
const replyTags = (name: RowName) => [`pult:handled:${name.extension}#${name.key}`];

/** A row's chips' texts, live, kept while they are equal, as `useSyncExternalStore` needs. */
function chipTexts(read: () => ReadonlyArray<ExtensionChip> | undefined) {
  let shown: ReadonlyArray<string> = [];
  return {
    get: () => {
      const now = (read() ?? []).map((chip) => chip.text);
      if (JSON.stringify(now) !== JSON.stringify(shown)) shown = now;
      return shown;
    },
    subscribe: (listener: () => void) => items.subscribe(listener),
  };
}

/** The last turn each row's page showed with none before it unread, by `rowId`, which a send from its reply box names (`turns/shown.ts`). */
const lastShown = new Map<string, string>();

/** A row's page showed its turns up to `last`, none before it unread; or, its first unread, none to send against (`src/turns/pane.ts`). */
export const turnsShown = (name: RowName, last: string | undefined) => {
  if (last === undefined) lastShown.delete(rowId(name));
  else lastShown.set(rowId(name), last);
};

/** Each page's reply box, kept for its tab, so every mount sees the same options. */
const boxes = new WeakMap<TurnsInput, MountOptions>();

/** The reply box of a row's page: a draft of its project, one per row, that becomes no thread, with no model control, no menus and no line naming where it goes; null for a page with none. */
export function replyBox(input: TurnsInput) {
  const reply = () => input.row()?.row.open.page?.reply;
  const project = reply()?.project;
  if (project === undefined) return null;
  const id = rowId(input);
  let options = boxes.get(input);
  if (options === undefined) {
    options = {
      draftHero: false,
      placeholder: {
        get: () => reply()?.placeholder ?? "Write your reply",
        subscribe: (listener) => items.subscribe(listener),
      },
      reply: { destination: null, suggestions: chipTexts(() => reply()?.chips) },
      replyBox: {
        locked: {
          get: () => items.replying(input),
          subscribe: (listener) => items.subscribe(listener),
        },
      },
      send: () => {
        const last = lastShown.get(id);
        return async (message) => {
          if (last === undefined)
            throw new Error(
              "This page has not shown its first turn yet, so a reply would answer nothing.",
            );
          // A model picked in the row's draft while it had a composer is none of the box's.
          return items.reply(transport, input, last, async () => ({
            ...(await message()),
            model: null,
          }));
        };
      },
    } satisfies MountOptions;
    boxes.set(input, options);
  }
  const target = {
    kind: "draft",
    environmentId: input.environmentId,
    projectId: project,
    tags: replyTags(input),
  } satisfies ViewTarget;
  return { key: JSON.stringify([id, project]), target, options };
}

/** The row's page where its tab is among `editors`. */
const turnsAmong = (editors: ReadonlyArray<unknown>, name: RowName) =>
  editors.find(
    (editor): editor is TurnsInput => editor instanceof TurnsInput && rowId(editor) === rowId(name),
  );

/** The files opened from a row's page, by resource, the latest page's each: while the page's tab is open, the composer under one, and what is cited of it, is the page's reply box. */
const openedFrom = new Map<string, RowName>();

/** `file` was opened from the row's page (`src/turns/pane.ts`). */
export function openedFromTurns({ environmentId, extension, key }: RowName, file: URI): void {
  openedFrom.set(file.toString(), { environmentId, extension, key });
  onDidChangeReplying.fire();
}

/** The composer a handled reply is written in: a draft of the target's project, one per row, that becomes no thread. */
function handledComposer(page: PageRow, key: string) {
  const target = page.row.open.reply?.target;
  if (target === undefined || !("handled" in target)) return undefined;
  const { handled } = target;
  const viewTarget = {
    kind: "draft",
    environmentId: page.environmentId,
    projectId: handled.project,
    tags: replyTags({ ...page, key: page.row.key }),
  } satisfies ViewTarget;
  let options = kept.get(key);
  if (options === undefined) {
    const poster = rowPoster(page);
    const destination = {
      get: () => {
        const now = items.row(page.environmentId, page.extension, page.row.key) ?? page;
        const name = posterName(
          { environmentId: page.environmentId, poster },
          starById,
          (environmentId, threadId) => threadStore.thread(environmentId, threadId)?.title,
        );
        const settled =
          "thread" in poster &&
          threadStore.thread(page.environmentId, poster.thread)?.settled === true;
        const note = now.row.open.reply?.note ?? (settled ? "settled" : null);
        return { name, note, open: null };
      },
      subscribe: (listener: () => void) => {
        const stops = [
          items.subscribe(listener),
          starStore.subscribe(listener),
          threadStore.subscribe(listener),
        ];
        return () => stops.forEach((stop) => stop());
      },
    };
    // Kept while its strings are equal, as `useSyncExternalStore` needs.
    let shownDestination: ReturnType<typeof destination.get> | undefined;
    options = {
      draftHero: false,
      placeholder: constant(handled.placeholder ?? "Write your reply"),
      ...(handled.model == null ? {} : { draftModel: constant(handled.model) }),
      reply: {
        destination: {
          get: () => {
            const now = destination.get();
            if (shownDestination?.name !== now.name || shownDestination.note !== now.note)
              shownDestination = now;
            return shownDestination;
          },
          subscribe: destination.subscribe,
        },
        suggestions: chipTexts(
          () => items.row(page.environmentId, page.extension, page.row.key)?.row.open.reply?.chips,
        ),
      },
      send: () => async (message) => {
        // The row drawn ahead by its reply's `then`; the composer refuses a second send until the answer.
        const answer = await items.send(
          transport,
          { environmentId: page.environmentId, extension: page.extension, key: page.row.key },
          await message(),
        );
        // The server refuses a handled composer's answer with no thread.
        if (answer.thread === undefined)
          throw new Error("unreachable: a handled composer's send was answered with no thread");
        void openPosterThread(poster, page.environmentId, answer.thread).catch(
          async (error: unknown) =>
            (await getService(INotificationService)).error(
              `Pult could not open the reply's thread: ${String(error)}`,
            ),
        );
        return answer;
      },
    } satisfies MountOptions;
    kept.clear();
    kept.set(key, options);
  }
  return { target: viewTarget, options };
}

/**
 * The composer of a row's reply that goes with the active editor: a page's reply box, on the page
 * and on a file opened from it while the page's tab is open; or, while the selection is still its
 * poster's, the composer under the file of the row a click last opened. Null otherwise, when the
 * composer is the selection's.
 */
export function rowComposer(
  active: { readonly resource?: URI | undefined } | null | undefined,
): { readonly key: string; readonly target: ViewTarget; readonly options: MountOptions } | null {
  if (active instanceof TurnsInput) return replyBox(active);
  const activeResource = active?.resource?.toString();
  const from = activeResource === undefined ? undefined : openedFrom.get(activeResource);
  if (from !== undefined) {
    const turns = turnsAmong(StandaloneServices.get(IEditorService).editors, from);
    const box = turns === undefined ? null : replyBox(turns);
    if (box !== null) return box;
  }
  if (replying === undefined || activeResource !== replying.resource) return null;
  const page = items.row(replying.environmentId, replying.extension, replying.key);
  const target = page?.row.open.reply?.target;
  if (page === undefined || target === undefined) return null;
  const poster = rowPoster(page);
  const selection = selectionTarget();
  const selected =
    "thread" in poster
      ? selection !== undefined &&
        "threadId" in selection &&
        selection.environmentId === page.environmentId &&
        selection.threadId === poster.thread
      : selectedStar() === poster.star;
  if (!selected) return null;
  if ("thread" in target) todo("a reply in a thread's own composer, `{ thread }`");
  // A republish with the same target keeps the mount; a new target mounts anew.
  const key = replyMountKey(replying.opened, page);
  const found = handledComposer(page, key);
  return found === undefined ? null : { key, ...found };
}

/**
 * Opens the row as its click does (`pult-shell.openExtensionRow <environmentId> <extension> <key>`):
 * its poster selected, the thread or the Star, and among the poster's tabs its page of turns, or
 * its file, the composer strip shown with its reply's composer under it.
 */
async function openRow(environmentId: unknown, extension: unknown, key: unknown): Promise<void> {
  const notifications = await getService(INotificationService);
  const page =
    typeof environmentId === "string" && typeof extension === "string" && typeof key === "string"
      ? items.row(environmentId, extension, key)
      : undefined;
  if (page === undefined) return void notifications.info("That row is no longer there.");
  const commands = await getService(ICommandService);
  const poster = rowPoster(page);
  if ("thread" in poster) {
    await commands.executeCommand("pult-shell.selectThread", page.environmentId, poster.thread);
    const selection = selectionTarget();
    // A switch cancelled over a modified file leaves the selection as it was.
    if (
      selection === undefined ||
      !("threadId" in selection) ||
      selection.threadId !== poster.thread
    )
      return;
  } else {
    if (starById(poster.star) === undefined)
      return void notifications.info(
        "The Star that posted it is not on any environment Pult holds.",
      );
    await commands.executeCommand("pult-shell.selectStar", poster.star);
    if (selectedStar() !== poster.star) return;
  }
  const { page: turns, file } = page.row.open;
  if (turns !== undefined) {
    const { title, icon = null } = page.row;
    const name = {
      environmentId: page.environmentId,
      extension: page.extension,
      key: page.row.key,
    };
    const editors = await getService(IEditorService);
    await editors.openEditor(
      turnsAmong(editors.editors, name) ?? new TurnsInput({ ...name, title, icon }),
      {
        pinned: true,
        revealIfOpened: true,
      },
    );
    return;
  }
  if (file === undefined) {
    if (page.row.open.reply !== undefined) todo("a row's reply opened with no file to sit under");
    return;
  }
  const resource = pultResource(page.environmentId, toUriPath(file));
  replying = {
    environmentId: page.environmentId,
    extension: page.extension,
    key: page.row.key,
    resource: resource.toString(),
    opened: ++opened,
  };
  openedFrom.delete(replying.resource);
  onDidChangeReplying.fire();
  await (await getService(IEditorService)).openEditor({ resource });
  if (page.row.open.reply !== undefined) await commands.executeCommand("pult-shell.showComposer");
}

/** `pult-shell.openExtensionRow`, not in the palette. Registered before the workbench starts. */
export function registerExtensionRowCommands(): void {
  registerAction2(
    class extends Action2 {
      constructor() {
        super({
          id: "pult-shell.openExtensionRow",
          title: { value: "Open Extension Row", original: "Open Extension Row" },
          f1: false,
        });
      }

      run(_: unknown, environmentId?: unknown, extension?: unknown, key?: unknown): Promise<void> {
        return openRow(environmentId, extension, key);
      }
    },
  );
}
