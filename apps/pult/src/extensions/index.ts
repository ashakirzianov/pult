// Extensions' UI items on the page (`ui.ts`): every held environment whose server config says
// `extensionUi` followed on `extensions.subscribeUi`, resubscribed on each session, its lists
// forgotten while it is not ready; an item's action sent with `extensions.act`, a refusal told
// with the extension's words; a row opened (`pult-shell.openExtensionRow`), its poster selected
// and, among the poster's tabs, its page of turns (`src/turns/`), whose reply box's send goes to
// the extension (`extensions.send`) and leaves the page where it is.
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
import type { ExtensionChip, ExtensionPoster } from "@t3tools/contracts/extensionUi";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { MountOptions, ViewTarget } from "../../view/main.tsx";
import { connection } from "../connection/index.ts";
import { followServerConfig } from "../connection/serverConfig.ts";
import type { PanelPoster } from "../panel/poster.ts";
import type { RoutePoster } from "../stars/plugin.ts";
import { starById } from "../stars/model.ts";
import { StarInput, StarThreadInput } from "../threads/pane.tsx";
import {
  explorerSelected,
  selectExplorer,
  selectStar,
  selectThread,
  selectedStar,
  selectionTarget,
} from "../threads/selection.ts";
import { TurnsInput } from "../turns/input.ts";
import { items } from "./items.ts";
import { type PageRow, posterLanding, rowId, type RowName, type Transport } from "./ui.ts";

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
export const routePoster = (poster: ExtensionPoster): PanelPoster =>
  "label" in poster
    ? { label: poster.label, icon: poster.icon }
    : "thread" in poster
      ? { thread: poster.thread }
      : {
          star: poster.star,
          channel: poster.channel ?? starById(poster.star)?.defaultChannel ?? "main",
        };

/** A row's poster (`routePoster`). */
export const rowPoster = (page: PageRow): PanelPoster => routePoster(page.row.poster);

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
 * Opens a poster (`posterLanding`): a thread poster's thread, a Star's default channel on the Star's
 * tab, which shows its newest conversation, another channel on its tab on this environment, even
 * with another open, awake or asleep.
 */
export async function openPoster(environmentId: string, poster: RoutePoster): Promise<void> {
  const landing = posterLanding(poster, "star" in poster ? starById(poster.star) : undefined);
  // A channel's tab follows the channel itself (`StarThreadInput`), whatever thread it is opened on.
  const threadId = "thread" in poster ? poster.thread : "";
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

const onDidChangeReplying = new Emitter<void>();
export const onDidChangeRowReply = onDidChangeReplying.event;

/** The tags of the draft a row's reply box writes in, one per row; named for the composer it had before its page. */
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

/** Pages drawn while the window was hidden or unfocused, by `rowId`: seen once the user is back. */
const unlooked = new Map<string, { readonly name: RowName; readonly last: string }>();
const looking = () => document.visibilityState === "visible" && document.hasFocus();

/** The user has looked at the page: one with `seen` tells its extension (a channel's read mark). */
const seen = (name: RowName, last: string) =>
  void items.seen(transport, name, last).then((refused) => {
    if (refused !== null)
      console.warn(`[pult-shell] the page of "${name.key}" could not be marked seen: ${refused}`);
  });

const lookedBack = () => {
  if (!looking()) return;
  for (const { name, last } of unlooked.values()) seen(name, last);
  unlooked.clear();
};
window.addEventListener("focus", lookedBack);
document.addEventListener("visibilitychange", lookedBack);

/** A row's page showed its turns up to `last`, none before it unread, `""` with none at all; or, its first unread, none to send against (`src/turns/pane.ts`). */
export const turnsShown = (name: RowName, last: string | undefined) => {
  if (last === undefined) return void lastShown.delete(rowId(name));
  lastShown.set(rowId(name), last);
  // A page of no turns has none to mark seen.
  if (last === "") return;
  if (looking()) return void seen(name, last);
  unlooked.set(rowId(name), { name, last });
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
      reply: { suggestions: chipTexts(() => reply()?.chips) },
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

/**
 * The composer of a row's reply that goes with the active editor: a page's reply box, on the page
 * and on a file opened from it while the page's tab is open. Null otherwise, when the composer is
 * the selection's.
 */
export function rowComposer(
  active: { readonly resource?: URI | undefined } | null | undefined,
): { readonly key: string; readonly target: ViewTarget; readonly options: MountOptions } | null {
  if (active instanceof TurnsInput) return replyBox(active);
  const activeResource = active?.resource?.toString();
  const from = activeResource === undefined ? undefined : openedFrom.get(activeResource);
  if (from !== undefined) {
    const turns = turnsAmong(StandaloneServices.get(IEditorService).editors, from);
    if (turns !== undefined) return replyBox(turns);
  }
  return null;
}

/**
 * Opens the row as its click does (`pult-shell.openExtensionRow <environmentId> <extension> <key>`):
 * its poster selected, the thread or the Star, and among the poster's tabs its page of turns; a
 * bare name's row (a channel's) selects the Explorer workspace and opens its page there.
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
  if ("label" in poster) {
    await selectExplorer();
    // A switch cancelled over a modified file leaves the selection as it was.
    if (!explorerSelected()) return;
  } else if ("thread" in poster) {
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
  if (page.row.open.page === undefined) return;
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
