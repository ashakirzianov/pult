// The drafts of new threads each environment's Pult plugin keeps (monore
// `pult/tasks/thread-drafts.task`, `pult/decisions`, `thread-drafts`), as its
// `GET drafts` answers: asked once `about` lists `thread-drafts` on a connect,
// and again a moment after each burst of changes in the folder it names,
// which the page follows as it follows the Stars directory. The cards read
// them, and the composer store's syncer (`view/drafts.ts`) loads them and
// saves the user's edits through `save`. A server without the feature
// answers nothing, and the page shows none.
import { connection } from "../connection/index.ts";
import type { Disposable } from "../files/files.ts";
import { environmentServer } from "../files/server.ts";
import { onDidChangePluginFeatures, pluginFeatures } from "../stars/about.ts";
import {
  createDraft,
  discardDraft,
  type DraftsAnswer,
  DRAFTS_FEATURE,
  type NewServerDraft,
  readDrafts,
  saveDraft,
  type ServerDraft,
  type ServerDraftChange,
  startDraft,
} from "../stars/plugin.ts";

export type { NewServerDraft, ServerDraft, ServerDraftChange };

/** How long a burst of changes settles before the page asks again. */
const REREAD_DELAY_MS = 300;

interface Reading {
  readonly features: ReadonlySet<string>;
  answer: DraftsAnswer | undefined;
  generation: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  watch: { readonly directory: string; disposable: Disposable | undefined } | undefined;
}

/** A server's draft, in the environment the page holds it by. */
export interface EnvironmentDraft {
  readonly environmentId: string;
  readonly draft: ServerDraft;
}

const readings = new Map<string, Reading>();
const listeners = new Set<() => void>();
let all: ReadonlyArray<EnvironmentDraft> = [];

function tell(): void {
  all = [...readings].flatMap(([environmentId, reading]) =>
    (reading.answer?.drafts ?? []).map((draft) => ({ environmentId, draft })),
  );
  for (const listener of listeners) listener();
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function drop(environmentId: string, reading: Reading): void {
  clearTimeout(reading.timer);
  reading.watch?.disposable?.dispose();
  readings.delete(environmentId);
}

/** Follows every environment whose plugin's `about` lists `thread-drafts` on this connect, and no other. */
function follow(): void {
  let changed = false;
  for (const [environmentId, reading] of readings) {
    if (pluginFeatures(environmentId) === reading.features) continue;
    drop(environmentId, reading);
    changed = true;
  }
  for (const environment of connection.environments) {
    const environmentId = environment.environmentId;
    const features = pluginFeatures(environmentId);
    if (readings.has(environmentId) || features?.has(DRAFTS_FEATURE) !== true) continue;
    readings.set(environmentId, {
      features,
      answer: undefined,
      generation: 0,
      timer: undefined,
      watch: undefined,
    });
    void read(environmentId);
  }
  if (changed) tell();
}

function askSoon(environmentId: string): void {
  const reading = readings.get(environmentId);
  if (reading === undefined) return;
  clearTimeout(reading.timer);
  reading.timer = setTimeout(() => void read(environmentId), REREAD_DELAY_MS);
}

async function read(environmentId: string): Promise<void> {
  const reading = readings.get(environmentId);
  const credential = connection.credential(environmentId);
  if (reading === undefined || credential === undefined) return;
  const generation = ++reading.generation;
  let answer: DraftsAnswer;
  try {
    answer = await readDrafts(credential);
  } catch (error) {
    if (readings.get(environmentId) !== reading || reading.generation !== generation) return;
    // The last answer stands until the folder changes again.
    console.warn(
      `[pult-shell] could not read the drafts of ${environmentId}: ${errorMessage(error)}`,
    );
    return;
  }
  if (readings.get(environmentId) !== reading || reading.generation !== generation) return;
  watch(environmentId, reading, answer.directory);
  if (JSON.stringify(answer) === JSON.stringify(reading.answer)) return;
  reading.answer = answer;
  tell();
}

/** Watches the drafts' folder, where the server can, asking again a moment after each burst of changes. */
function watch(environmentId: string, reading: Reading, directory: string): void {
  if (reading.watch?.directory === directory) return;
  reading.watch?.disposable?.dispose();
  const watching: NonNullable<Reading["watch"]> = { directory, disposable: undefined };
  reading.watch = watching;
  const server = environmentServer(environmentId);
  void server.features().then(
    (features) => {
      if (!features.watchEntries || reading.watch !== watching) return;
      watching.disposable = server.watchEntries(directory, {
        subscribed: async () => {},
        changed: () => askSoon(environmentId),
        gone: () => {
          if (reading.watch === watching) reading.watch = undefined;
          askSoon(environmentId);
        },
      });
    },
    (error: unknown) =>
      console.warn(
        `[pult-shell] could not follow the drafts of ${environmentId}: ${errorMessage(error)}`,
      ),
  );
}

/** Every environment's drafts not yet started, for `useSyncExternalStore`: the same array until one changes. */
export const serverDrafts = {
  get: () => all,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** The environment's draft `id`, while its server lists it unstarted. */
export function serverDraft(environmentId: string, id: string): ServerDraft | undefined {
  return readings.get(environmentId)?.answer?.drafts.find((draft) => draft.id === id);
}

/** Whether the environment's server keeps drafts, as its plugin's `about` says on this connect, New Thread being refused on one that does not; undefined while it is unread. */
export function keepsDrafts(environmentId: string): boolean | undefined {
  return pluginFeatures(environmentId)?.has(DRAFTS_FEATURE);
}

/** Whether the environment's drafts have been read: before that a draft not listed may yet be. */
function draftsRead(environmentId: string): boolean {
  return readings.get(environmentId)?.answer !== undefined;
}

/**
 * Puts a write's outcome in place of the listed draft, the saved draft or
 * none, or a draft `made` first, so the page reads its own write at once; a
 * read already on its way is dropped, and the folder's change reads the
 * drafts again.
 */
function took(
  environmentId: string,
  id: string,
  saved: ServerDraft | undefined,
  made = false,
): void {
  const reading = readings.get(environmentId);
  if (reading?.answer === undefined) return;
  reading.generation += 1;
  reading.answer = {
    ...reading.answer,
    drafts: made
      ? [
          ...(saved === undefined ? [] : [saved]),
          ...reading.answer.drafts.filter((draft) => draft.id !== id),
        ]
      : reading.answer.drafts.flatMap((draft) =>
          draft.id !== id ? [draft] : saved === undefined ? [] : [saved],
        ),
  };
  tell();
  askSoon(environmentId);
}

/** The credential of an environment whose drafts the page reads; a throw for one it does not. */
function credentialOf(environmentId: string) {
  const credential = connection.credential(environmentId);
  if (credential === undefined || !readings.has(environmentId))
    throw new Error(`The page reads no drafts of ${environmentId}.`);
  return credential;
}

/** Makes a draft by the id the page picked (New Thread's); the folder's change lists it everywhere. */
async function create(environmentId: string, id: string, draft: NewServerDraft) {
  const made = await createDraft(credentialOf(environmentId), id, draft);
  took(environmentId, id, made, true);
  return made;
}

/** Saves the page's change of a draft; the folder's change reads it again everywhere. */
export async function save(
  environmentId: string,
  id: string,
  change: ServerDraftChange,
): Promise<ServerDraft> {
  const saved = await saveDraft(credentialOf(environmentId), id, change);
  took(environmentId, id, saved);
  return saved;
}

/** Marks the draft started as the thread its send created: it leaves every page. */
async function markStarted(environmentId: string, id: string, threadId: string) {
  await startDraft(credentialOf(environmentId), id, threadId);
  took(environmentId, id, undefined);
}

/** Discards the draft on the server, for every page. */
export async function discard(environmentId: string, id: string) {
  await discardDraft(credentialOf(environmentId), id);
  took(environmentId, id, undefined);
}

/** Starts following the environments' drafts, and the syncer that keeps them in the composer store, loaded without the rest of the view as the carry loads it. */
export function startServerDrafts(): void {
  connection.onDidChange(follow);
  onDidChangePluginFeatures(follow);
  follow();
  void import("../../view/drafts.ts").then((module) =>
    module.syncServerDrafts({
      get: serverDrafts.get,
      subscribe: serverDrafts.subscribe,
      read: draftsRead,
      keeps: keepsDrafts,
      create,
      save,
      markStarted,
    }),
  );
}
