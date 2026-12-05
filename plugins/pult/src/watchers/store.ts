/**
 * What the runtime keeps of a watcher in the plugin's state, never the Star's (design §6): under
 * `watchers/<star id>/<name>/` its `state.json`, `cursors.json`, `record.jsonl` and `load.json`; a
 * Star's raised failure events in `watchers/<star id>/failures.jsonl`. Rewrites are written aside, then moved in.
 */
import { Effect, FileSystem, Path, Schema } from "../host.ts";
import type { CallRecord } from "./derive/api.ts";

/** The record keeps a watcher's last 1,000 handled events, trimmed back to them when it holds this many more. */
const RECORD_KEEPS = 1_000;
const RECORD_SLACK = 100;

/** How a handler's run ended. `refused`: the event's data did not match its source's definition, and no handler ran. */
export type Outcome = "returned" | "threw" | "timedOut" | "refused";

/** An event as a source delivered it, its `data` encoded. */
export interface Delivered {
  readonly id: string;
  readonly source: string;
  readonly type: string;
  readonly subject: string;
  readonly time: string;
  readonly data: unknown;
}

/** One handled event in a watcher's record: everything §9's replay needs, `state` calls included, in call order. */
export interface RecordEntry {
  readonly event: Delivered;
  /** The subscription that took it, as its cursor is keyed. */
  readonly subscription: string;
  readonly version: string;
  readonly outcome: Outcome;
  readonly error?: string;
  /** An inline tool's answer to the thread, its handler's return as JSON. */
  readonly result?: unknown;
  readonly calls: ReadonlyArray<CallRecord>;
  readonly started: string;
  readonly ended: string;
}

export interface LoadState {
  /** The last version that loaded, which runs while the files on disk do not. */
  readonly good: string | null;
  /** The last version refused, whose failed-load event is raised once. */
  readonly failed: string | null;
}

const readLines = Effect.fn("Watchers.readLines")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(file))) return [];
  return (yield* fs.readFileString(file)).split("\n").filter((line) => line !== "");
});

const Json = Schema.fromJsonString(Schema.Unknown);
const JsonPretty = Schema.fromJsonString(Schema.Unknown, { space: 2 });
const parseJson = Schema.decodeEffect(Json);
export const toJson = Schema.encodeEffect(Json);
/** A value as JSON would carry it: what a JSON round trip leaves. */
export const asJson = (value: unknown) => Effect.flatMap(toJson(value), parseJson);
const toPrettyJson = Schema.encodeEffect(JsonPretty);

/** Files written aside in this process, each under its own name; one server owns its state folder. */
let asides = 0;

const writeAtomically = Effect.fn("Watchers.writeAtomically")(function* (
  target: string,
  text: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(target), { recursive: true });
  const aside = `${target}.${(asides++).toString(36)}.tmp`;
  yield* fs.writeFileString(aside, text);
  yield* fs.rename(aside, target);
});

export const writeJson = Effect.fn("Watchers.writeJson")(function* (
  target: string,
  value: unknown,
) {
  yield* writeAtomically(target, `${yield* toPrettyJson(value)}\n`);
});

/** A JSON file as its writer wrote it, `empty` where there is none. */
export const readJson = Effect.fn("Watchers.readJson")(function* <A>(file: string, empty: A) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(file))) return empty;
  return (yield* parseJson(yield* fs.readFileString(file))) as A;
});

const readJsonLines = <A>(file: string) =>
  Effect.flatMap(readLines(file), (lines) =>
    Effect.forEach(lines, (line) => Effect.map(parseJson(line), (value) => value as A)),
  );

/** The files of one watcher: `dir` is `watchers/<star id>/<name>`. */
export const watcherFiles = (path: Path.Path, dir: string) => {
  const state = path.join(dir, "state.json");
  const cursors = path.join(dir, "cursors.json");
  const record = path.join(dir, "record.jsonl");
  const load = path.join(dir, "load.json");
  /** Lines in the record as last counted, so appending need not read it. */
  let recorded: number | undefined;
  return {
    dir,
    record,
    readState: readJson<Record<string, unknown>>(state, {}),
    writeState: (values: Record<string, unknown>) => writeJson(state, values),
    readCursors: readJson<Record<string, string>>(cursors, {}),
    writeCursors: (values: Record<string, string>) => writeJson(cursors, values),
    readLoad: readJson<LoadState>(load, { good: null, failed: null }),
    writeLoad: (value: LoadState) => writeJson(load, value),
    readRecord: readJsonLines<RecordEntry>(record),
    append: Effect.fn("Watchers.appendRecord")(function* (entry: RecordEntry) {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(dir, { recursive: true });
      recorded ??= (yield* readLines(record)).length;
      yield* fs.writeFileString(record, `${yield* toJson(entry)}\n`, { flag: "a" });
      recorded += 1;
      if (recorded < RECORD_KEEPS + RECORD_SLACK) return;
      const kept = (yield* readLines(record)).slice(-RECORD_KEEPS);
      yield* writeAtomically(record, `${kept.join("\n")}\n`);
      recorded = kept.length;
    }),
  };
};

export type WatcherFiles = ReturnType<typeof watcherFiles>;

/** A Star's raised failure events, oldest first. */
export const readFailures = (file: string) => readJsonLines<Delivered>(file);

/** Appends a raised failure event to its Star's `failures.jsonl`, kept to its last 1,000 as a record is. */
export const appendFailure = Effect.fn("Watchers.appendFailure")(function* (
  file: string,
  event: Delivered,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, `${yield* toJson(event)}\n`, { flag: "a" });
  const lines = yield* readLines(file);
  if (lines.length >= RECORD_KEEPS + RECORD_SLACK)
    yield* writeAtomically(file, `${lines.slice(-RECORD_KEEPS).join("\n")}\n`);
});
