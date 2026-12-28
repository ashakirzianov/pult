// Drafts of new threads (monore `pult/tasks/thread-drafts.task/design.md`): one JSON record per draft
// in the plugin's data folder, `drafts/`, an agent's and the user's alike. Pages read and save them
// through the routes (`routes.ts`), agents through the tools (`tools.ts`). A started draft keeps only
// its id, title, project and thread.
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts/orchestrationV2";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ThreadTag } from "@t3tools/contracts/threadTags";

import { DateTime, Effect, FileSystem, Path, Schema, Semaphore } from "../host.ts";

/** A draft waiting to be sent: what `pult_thread_draft_create` takes, as it stands now. */
const OpenDraft = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  projectId: Schema.String,
  message: Schema.String,
  /** The workspace the thread is launched in; null for the project's default. */
  workspaceStrategy: Schema.NullOr(OrchestrationV2ThreadLaunchWorkspaceStrategy),
  tags: Schema.Array(ThreadTag),
  /** The model; null for the one the composer picks. */
  modelSelection: Schema.NullOr(ModelSelection),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  snoozedUntil: Schema.NullOr(Schema.String),
  created: Schema.String,
});
export type OpenDraft = typeof OpenDraft.Type;

/** A draft a page makes (New Thread), by an id it picked: what it holds then, its snooze and time the server's. */
const { id: _id, snoozedUntil: _snoozed, created: _created, ...pageFields } = OpenDraft.fields;
export const PageDraft = Schema.Struct(pageFields);

/** A draft the user sent: its thread's from then on, kept so whoever prepared it can find the thread. */
const StartedDraft = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  projectId: Schema.String,
  created: Schema.String,
  threadId: Schema.String,
});
export type StartedDraft = typeof StartedDraft.Type;

const DraftRecord = Schema.Union([StartedDraft, OpenDraft]);
export type DraftRecord = typeof DraftRecord.Type;

const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(DraftRecord));
const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(DraftRecord));

export const isStarted = (draft: DraftRecord): draft is StartedDraft => "threadId" in draft;

/** What a change of a draft not yet started may set: each field given replaces the draft's; its project only from a page (`routes.ts`), the tools taking none. */
export const DraftChange = Schema.Struct({
  title: Schema.optional(Schema.String),
  projectId: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  workspaceStrategy: Schema.optional(Schema.NullOr(OrchestrationV2ThreadLaunchWorkspaceStrategy)),
  tags: Schema.optional(Schema.Array(ThreadTag)),
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  snoozedUntil: Schema.optional(Schema.NullOr(Schema.String)),
});
export type DraftChange = typeof DraftChange.Type;

/** Why a call on a draft was refused: none of that id, or one already started. */
export class DraftRefused extends Schema.TaggedError<DraftRefused>()("DraftRefused", {
  reason: Schema.Literals(["not-found", "started", "unavailable"]),
  message: Schema.String,
}) {}

const notFound = (id: string) =>
  new DraftRefused({ reason: "not-found", message: `No draft has the id "${id}" on this server.` });

/** An id is one path segment of the folder: a UUID, a page's or a tool's, or a request's digest (`tools.ts`). */
export const ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

export const make = Effect.fn("PultDrafts.make")(function* (dataDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(dataDir, "drafts");
  yield* fs.makeDirectory(directory, { recursive: true });
  // One writer at a time, so a change reads the record it replaces.
  const lock = yield* Semaphore.make(1);
  const fileOf = (id: string) => path.join(directory, `${id}.json`);
  const unavailable = (error: { readonly message: string }) =>
    new DraftRefused({ reason: "unavailable", message: error.message });

  const read = Effect.fn("PultDrafts.read")(function* (id: string) {
    if (!ID_PATTERN.test(id)) return yield* notFound(id);
    const text = yield* fs
      .readFileString(fileOf(id))
      .pipe(
        Effect.mapError((error) =>
          error.reason._tag === "NotFound" ? notFound(id) : unavailable(error),
        ),
      );
    return yield* decodeRecord(text).pipe(Effect.mapError(unavailable));
  });

  const write = Effect.fn("PultDrafts.write")(function* (record: DraftRecord) {
    // Renamed over, so a page following the folder never reads half a record.
    const file = fileOf(record.id);
    yield* fs.writeFileString(`${file}.tmp`, `${yield* encodeRecord(record)}\n`);
    yield* fs.rename(`${file}.tmp`, file);
    return record;
  }, Effect.mapError(unavailable));

  /** Every draft, newest first; a file that is no record is told and left out. */
  const list = Effect.gen(function* () {
    const names = yield* fs.readDirectory(directory).pipe(Effect.mapError(unavailable));
    const records: DraftRecord[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const record = yield* read(name.slice(0, -".json".length)).pipe(
        Effect.catch((error) =>
          error.reason === "not-found"
            ? Effect.undefined
            : Effect.logWarning(`A draft's file is no draft: ${name}.`, { error }).pipe(
                Effect.as(undefined),
              ),
        ),
      );
      if (record !== undefined) records.push(record);
    }
    return records.toSorted(
      (a, b) => b.created.localeCompare(a.created) || a.id.localeCompare(b.id),
    );
  });

  /** The draft to change, refused once started. */
  const open = (id: string) =>
    read(id).pipe(
      Effect.filterOrFail(
        (record): record is OpenDraft => !isStarted(record),
        (record) =>
          new DraftRefused({
            reason: "started",
            message: `The draft "${id}" was started as thread ${(record as StartedDraft).threadId}: it is its thread's.`,
          }),
      ),
    );

  return {
    directory,
    list,
    read,
    /** Writes a new draft; one of the same id already there is returned unchanged (a retried create). */
    create: (draft: Omit<OpenDraft, "created">) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          if (!ID_PATTERN.test(draft.id))
            return yield* Effect.die(`A draft's id is no path segment: ${draft.id}`);
          const existing = yield* read(draft.id).pipe(
            Effect.catchIf(
              (error) => error.reason === "not-found",
              () => Effect.undefined,
            ),
          );
          if (existing !== undefined) return existing;
          const created = DateTime.formatIso(yield* DateTime.now);
          return yield* write({ ...draft, created });
        }),
      ),
    update: (id: string, change: DraftChange) =>
      lock.withPermits(1)(
        Effect.flatMap(open(id), (record) =>
          write({
            ...record,
            ...Object.fromEntries(
              Object.entries(change).filter(([, value]) => value !== undefined),
            ),
          }),
        ),
      ),
    /** The draft became `threadId`: it keeps only what finds the thread. */
    start: (id: string, threadId: string) =>
      lock.withPermits(1)(
        Effect.flatMap(open(id), (record) =>
          write({
            id: record.id,
            title: record.title,
            projectId: record.projectId,
            created: record.created,
            threadId,
          }),
        ),
      ),
    remove: (id: string) =>
      lock.withPermits(1)(
        Effect.flatMap(open(id), () => fs.remove(fileOf(id)).pipe(Effect.mapError(unavailable))),
      ),
  };
});

export type Drafts = Effect.Success<ReturnType<typeof make>>;
