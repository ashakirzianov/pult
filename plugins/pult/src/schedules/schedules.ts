// The Stars' schedules (monore `pult/decisions/star-schedules.md`), read again when the watch names one,
// a run comes due, or ten minutes passed. A run is one delivery as the plugin, then its record in
// `.pult/runs/`; a silent command leaves none, only memory. One with `on: monore.changed` is a
// subscription instead, its place kept in `.pult/runs/<name>/cursor`.
import {
  Cause,
  DateTime,
  Digest,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Path,
  Scheduler,
  ServerConfig,
  ServerEnvironment,
  Stream,
  WorkspaceEntries,
} from "../host.ts";
import type { Channel } from "../stars/channels.ts";
import { caption, type Deliver, type From } from "../stars/deliver.ts";
import type { CommandOutcome, RunCommand } from "./command.ts";
import type { Star, Stars, StarsView } from "../stars/stars.ts";
import type { CursorLost, Source } from "../watchers/runtime.ts";
import { type Delivered, toJson } from "../watchers/store.ts";
import {
  isRunFileName,
  type LastRun,
  parseLastRun,
  type RunRecord,
  RUNS_DIRECTORY,
  runFileName,
  runRecordText,
} from "./run.ts";
import {
  type ChangesetSchedule,
  latestDue,
  minuteOf,
  nextDue,
  type Parsed,
  parseSchedule,
  type Rule,
  ruleInWords,
  type Schedule,
  SCHEDULES_DIRECTORY,
  scheduleName,
  type TimedSchedule,
  wallClock,
} from "./schedule.ts";

/** The watch's backstop: a schedule it never told of is read this long after the last read at most. */
const BACKSTOP_MS = 10 * 60_000;
/** A run delivered later than this says how late. */
const LATE_MS = 5 * 60_000;
/** A changeset not passed, its command or its delivery failed, is tried again after this. */
const RETRY = Duration.minutes(1);

/** A schedule as `GET /stars` serves it, by name; `rule`, `timezone` and `channel` null for a file that is no schedule. */
export interface ScheduleView {
  readonly name: string;
  /** The file's `title`, shown in place of the name; null where it has none or is no schedule. */
  readonly title: string | null;
  readonly path: string;
  readonly rule: string | null;
  /** The rule's kind, `changeset` for `on: monore.changed`, which the page draws its icon by; null for a file that is no schedule. */
  readonly kind: Rule["kind"] | "changeset" | null;
  readonly timezone: string | null;
  /** The channel its runs land in: its `to`, else the Star's default channel. */
  readonly channel: Channel | null;
  /** The next due instant, ISO; null where none is. */
  readonly next: string | null;
  /** A one-off whose run has a record. */
  readonly spent: boolean;
  /** Why the file will not run, else null. */
  readonly problem: string | null;
  readonly last: LastRun | null;
}

export type StarsViewWithSchedules = Omit<StarsView, "stars"> & {
  readonly stars: ReadonlyArray<
    StarsView["stars"][number] & { readonly schedules: ReadonlyArray<ScheduleView> }
  >;
};

export interface Schedules {
  /** Whether this server fires schedules: no `schedules-off` in its state. */
  readonly firing: Effect.Effect<boolean>;
  /** The view with each Star's schedules, read again first where the watch said they changed. */
  readonly withSchedules: (view: StarsView) => Effect.Effect<StarsViewWithSchedules>;
}

/** One file of a Star's schedules, as last read. */
interface ScheduleFile {
  readonly name: string;
  readonly path: string;
  readonly text: string;
  /** No run due before this fires: the minute the file last changed. */
  readonly floor: number;
  readonly parsed: Parsed;
  readonly problem: string | null;
  /** The run records' files of the schedule, by name. */
  readonly runs: ReadonlySet<string>;
  readonly last: LastRun | null;
}

/** A schedule that follows monore, its file's text as it started; its Star as last read. */
interface Followed {
  star: Star;
  readonly schedule: ChangesetSchedule;
  readonly text: string;
}

interface StarSchedules {
  readonly star: Star;
  readonly files: ReadonlyArray<ScheduleFile>;
}

/** Whether a changed path, relative to the Stars directory, may change what a Star's schedules are. */
export function namesSchedules(changed: string): boolean {
  const [folder, system, inside, ...rest] = changed.split("/");
  if (folder === undefined || folder === "") return false;
  if (system === undefined) return true;
  if (system !== ".pult") return false;
  return (
    inside === undefined || inside === "schedules" || (inside === "star.yaml" && rest.length === 0)
  );
}

const lateness = (ms: number) => {
  const minutes = Math.floor(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${minutes}m` : `${hours}h ${minutes % 60}m`;
};

const notInterrupted = <E>(cause: Cause.Cause<E>) => !Cause.hasInterruptsOnly(cause);

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What a run sends, or why it failed before it had a message. */
type Message = { readonly text: string; readonly from: From } | { readonly failed: string };

/** Pult's own sender where it tells of a schedule. */
const aboutSchedule = (name: string): From => ({
  line: `Pult, about schedule ${name}`,
  caption: caption(`From Pult, about schedule ${name}`),
});

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

/** Why a one-off with no record will never run: its time had passed when the file was written. */
const passedProblem = (file: ScheduleFile): string | undefined => {
  if (!file.parsed.ok) return undefined;
  const { schedule } = file.parsed;
  if (schedule.under !== undefined || schedule.rule.kind !== "once") return undefined;
  const due = latestDue(schedule, Number.POSITIVE_INFINITY);
  if (due === undefined || due >= file.floor || file.runs.has(runFileName(due))) return undefined;
  return `it is a one-off for ${wallClock(schedule.zone, due)} ${schedule.timezone}, which had passed when the file was written`;
};

export const make = Effect.fn("Schedules.make")(function* (
  stars: Pick<Stars, "directory" | "list">,
  deliver: Deliver,
  runCommand: RunCommand,
  /** `monore.changed`, as the watchers read it. */
  changes: Pick<Source, "subscribe">,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const scheduler = yield* Scheduler.Scheduler;
  const entries = yield* WorkspaceEntries.WorkspaceEntries;
  const digest = yield* Digest.Digest;
  const scope = yield* Effect.scope;

  const environmentId = yield* environment.getEnvironmentId;
  const offFile = path.join(config.stateDir, "plugins", "pult", "schedules-off");

  let known: ReadonlyArray<StarSchedules> = [];
  /** Set at start, by the watch, and after a run fired; cleared as a pass begins to read. */
  let stale = true;
  let readAt: number | undefined;
  let earliestDue: number | undefined;
  let watching = false;
  /** The keys of the problems told this run of the server; the delivery's key holds across restarts. */
  const told = new Set<string>();
  /** The runs fired this run of the server whose record failed to write: not fired again until a restart. */
  const unrecorded = new Set<string>();
  const runKey = (star: Star, name: string, due: number) => `${star.id}:${name}:${iso(due)}`;
  /** A watcher's last due run this run of the server, by `<star>:<name>`: a silent run leaves no record. */
  const ran = new Map<string, number>();
  /** The watchers whose last run failed, by `<star>:<name>`: told once per streak. */
  const failing = new Set<string>();
  /** The schedules that follow monore, by `<star>:<name>`. */
  const followed = new Map<
    string,
    { readonly its: Followed; readonly fiber: Fiber.Fiber<unknown, unknown> }
  >();

  const firing = Effect.map(fs.exists(offFile), (off) => !off).pipe(
    Effect.catchCause((cause) =>
      Effect.as(Effect.logWarning("Could not look for schedules-off.", { offFile, cause }), false),
    ),
  );

  const subscribe = Effect.gen(function* () {
    watching = true;
    yield* entries.watch({ cwd: stars.directory }).pipe(
      Stream.runForEach((batch) =>
        Effect.sync(() => {
          if (batch.truncated || batch.changes.some((change) => namesSchedules(change.path)))
            stale = true;
        }),
      ),
      Effect.catchCauseIf(notInterrupted, (cause) =>
        Effect.logWarning("The watch of the Stars directory failed.", { cause }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          watching = false;
          stale = true;
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  /** A file of a Star's schedules; one that fails to read, or whose runs fail to, is a problem of its own. */
  const readOne = Effect.fn("Schedules.readOne")(function* (
    folder: string,
    runs: string,
    file: string,
  ) {
    const name = scheduleName(file);
    if (name === undefined) return [];
    const filePath = path.join(folder, file);
    const runsFolder = path.join(runs, name);
    /** A file that will not run: no run is due, and `problem` says why. */
    const problem = (
      text: string,
      why: string,
      parsed: Parsed = { ok: false, problem: why },
    ): ReadonlyArray<ScheduleFile> => [
      {
        name,
        path: filePath,
        text,
        floor: Number.POSITIVE_INFINITY,
        parsed,
        problem: why,
        runs: new Set(),
        last: null,
      },
    ];
    const failed =
      (text: string, why: string) =>
      <E>(cause: Cause.Cause<E>) =>
        Effect.succeed(problem(text, `${why}: ${messageOf(Cause.squash(cause))}`));
    return yield* Effect.gen(function* () {
      const info = yield* fs.stat(filePath);
      if (info.type !== "File") return [];
      const text = yield* fs.readFileString(filePath);
      if (Option.isNone(info.mtime))
        return problem(
          text,
          "the file system gives it no modification time, which its first run is counted from",
        );
      const floor = minuteOf(info.mtime.value.getTime());
      const parsed = parseSchedule(name, text);
      return yield* Effect.gen(function* () {
        const runFiles = (yield* fs.exists(runsFolder))
          ? (yield* fs.readDirectory(runsFolder)).filter(isRunFileName).toSorted()
          : [];
        const newest = runFiles.at(-1);
        const last =
          newest === undefined
            ? null
            : (parseLastRun(yield* fs.readFileString(path.join(runsFolder, newest))) ?? null);
        return [
          {
            name,
            path: filePath,
            text,
            floor,
            parsed,
            problem: null,
            runs: new Set(runFiles),
            last,
          } satisfies ScheduleFile,
        ];
      }).pipe(
        Effect.catchCauseIf(notInterrupted, (cause) =>
          Effect.succeed(
            problem(
              text,
              `its runs, \`${RUNS_DIRECTORY}/${name}\`, could not be read: ${messageOf(Cause.squash(cause))}`,
              parsed,
            ),
          ),
        ),
      );
    }).pipe(Effect.catchCauseIf(notInterrupted, failed("", "it could not be read")));
  });

  /** Every Star's schedule files, the old form's alone (a bundle's events are its watchers'); a Star whose folder fails to list has none, logged. */
  const read = Effect.gen(function* () {
    const found = (yield* stars.list).filter((star) => star.form === "folder");
    known = yield* Effect.forEach(found, (star) =>
      Effect.gen(function* () {
        const folder = path.join(star.root, SCHEDULES_DIRECTORY);
        if (!(yield* fs.exists(folder))) return { star, files: [] };
        const runs = path.join(star.root, RUNS_DIRECTORY);
        const names = (yield* fs.readDirectory(folder)).toSorted();
        const files = yield* Effect.forEach(names, (file) => readOne(folder, runs, file));
        return { star, files: files.flat() };
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.as(
            Effect.logWarning("Could not read a Star's schedules.", { starId: star.id, cause }),
            { star, files: [] },
          ),
        ),
      ),
    );
  }).pipe(Effect.withSpan("Schedules.read"));

  /** One delivery of a run, by `key` once, or its failure before any: what its record says of it. */
  const send = Effect.fn("Schedules.send")(function* (
    star: Star,
    schedule: Schedule,
    key: string,
    message: Message,
  ) {
    const outcome =
      "failed" in message
        ? { result: "failed" as const, error: message.failed, thread: null }
        : yield* deliver({
            star,
            text: message.text,
            from: message.from,
            key: `schedule:${schedule.name}:${key}`,
            to: schedule.to,
            sender: "plugin",
          }).pipe(
            Effect.map((delivered) => ({
              result: delivered.outcome,
              error: null,
              thread: delivered.threadId,
            })),
            Effect.catchCauseIf(notInterrupted, (cause) =>
              Effect.succeed({
                result: "failed" as const,
                error: messageOf(Cause.squash(cause)),
                thread: null,
              }),
            ),
          );
    if (outcome.result === "failed")
      yield* Effect.logWarning("A Star's scheduled run failed.", {
        starId: star.id,
        schedule: schedule.name,
        error: outcome.error,
      });
    return outcome;
  });

  const runsFolder = (star: Star, name: string) => path.join(star.root, RUNS_DIRECTORY, name);

  const writeRecord = Effect.fn("Schedules.writeRecord")(function* (
    star: Star,
    name: string,
    due: number,
    outcome: Pick<RunRecord, "result" | "error" | "thread">,
  ) {
    const record: RunRecord = {
      schedule: name,
      due: iso(due),
      environment: environmentId,
      fired: iso(DateTime.toEpochMillis(yield* DateTime.now)),
      ...outcome,
    };
    const folder = runsFolder(star, name);
    yield* fs.makeDirectory(folder, { recursive: true });
    yield* fs.writeFileString(path.join(folder, runFileName(due)), runRecordText(record));
  });

  /**
   * One delivery of the run due at `due`, or its failure before any, then its record; a failed
   * delivery is recorded and not retried, and a record that fails to write keeps the run from
   * firing again until a restart.
   */
  const fire = Effect.fn("Schedules.fire")(function* (
    star: Star,
    schedule: TimedSchedule,
    due: number,
    message: Message,
  ) {
    const outcome = yield* send(star, schedule, iso(due), message);
    yield* writeRecord(star, schedule.name, due, outcome).pipe(
      Effect.catchCauseIf(notInterrupted, (cause) => {
        unrecorded.add(runKey(star, schedule.name, due));
        return Effect.logError(
          "Could not record a Star's scheduled run; it does not fire again until the server restarts.",
          {
            starId: star.id,
            schedule: schedule.name,
            due: iso(due),
            result: outcome.result,
            cause,
          },
        );
      }),
    );
  });

  /** A plain schedule's due run: its message, saying how late where it is. */
  const fireMessage = Effect.fn("Schedules.fireMessage")(function* (
    star: Star,
    schedule: TimedSchedule,
    due: number,
  ) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const late = now - due > LATE_MS ? `, delivered ${lateness(now - due)} late` : "";
    const when = `due ${wallClock(schedule.zone, due)} ${schedule.timezone}${late}`;
    yield* fire(star, schedule, due, {
      text: schedule.text,
      from: {
        line: `schedule ${schedule.name}, ${when}`,
        caption: caption("From schedule", schedule.name, null, when),
      },
    });
  });

  /** What a command that ran at `started` printed, after its schedule's text. */
  const printed = (schedule: Schedule, started: number, output: string): Message => {
    const ran = `ran ${wallClock(schedule.zone, started)} ${schedule.timezone}`;
    return {
      text: `${schedule.text}\n\n${output}`,
      from: {
        line: `schedule ${schedule.name}'s command, ${ran}`,
        caption: caption("From schedule", schedule.name, null, `its command, ${ran}`),
      },
    };
  };

  /** Tells a schedule's channel its command failed; whether it was told. */
  const tellFailing = (star: Star, schedule: Schedule, run: string, error: string) =>
    deliver({
      star,
      text: `\`${SCHEDULES_DIRECTORY}/${schedule.name}.md\`'s command failed: ${error}. Pult tells you again only after it has run cleanly.`,
      from: aboutSchedule(schedule.name),
      key: `schedule-command-failed:${schedule.name}:${run}`,
      to: schedule.to,
      sender: "plugin",
    }).pipe(
      Effect.as(true),
      Effect.catchCauseIf(notInterrupted, (cause) =>
        Effect.as(
          Effect.logWarning("Could not tell a Star its schedule's command failed.", {
            starId: star.id,
            schedule: schedule.name,
            cause,
          }),
          false,
        ),
      ),
    );

  /**
   * A watcher's due run: its command, then its message followed by what the command printed, or
   * its failure, told to the Star once per streak of failures. A silent run is remembered alone.
   */
  const watch = Effect.fn("Schedules.watch")(function* (
    star: Star,
    schedule: TimedSchedule,
    command: string,
    due: number,
  ) {
    const key = `${star.id}:${schedule.name}`;
    ran.set(key, due);
    const started = DateTime.toEpochMillis(yield* DateTime.now);
    const outcome: CommandOutcome = yield* runCommand(star.root, command);
    if (outcome.kind !== "failed") failing.delete(key);
    switch (outcome.kind) {
      case "silent":
        return false;
      case "printed":
        yield* fire(star, schedule, due, printed(schedule, started, outcome.output));
        return true;
      case "failed":
        yield* fire(star, schedule, due, { failed: outcome.error });
        if (!failing.has(key)) {
          failing.add(key);
          yield* tellFailing(star, schedule, iso(due), outcome.error);
        }
        return true;
    }
  });

  const cursorFile = (star: Star, name: string) => path.join(runsFolder(star, name), "cursor");

  /** Its place, none where the file held one under another path: a place is one path's, and an edited `under` starts from now. */
  const readCursor = Effect.fn("Schedules.readCursor")(function* (
    star: Star,
    { name, under }: ChangesetSchedule,
  ) {
    const file = cursorFile(star, name);
    if (!(yield* fs.exists(file))) return undefined;
    const [, id, of] = /^(\S*)(?: (.*))?$/m.exec(yield* fs.readFileString(file)) ?? [];
    return of === undefined || of === under ? id : undefined;
  });

  /** The last changeset a schedule passed and the path it is of, written aside and moved in: one cut short is a place lost. */
  const writeCursor = Effect.fn("Schedules.writeCursor")(function* (
    star: Star,
    { name, under }: ChangesetSchedule,
    id: string,
  ) {
    const file = cursorFile(star, name);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(`${file}.tmp`, `${id} ${under}\n`);
    yield* fs.rename(`${file}.tmp`, file);
  });

  /**
   * One changeset of a schedule that follows monore: its command, then its message followed by what
   * the command printed, its record, and the cursor. Fails `held`, the cursor where it was, when the
   * command or the delivery did.
   */
  const passChangeset = Effect.fn("Schedules.passChangeset")(function* (
    star: Star,
    schedule: ChangesetSchedule,
    event: Delivered,
  ) {
    const key = `${star.id}:${schedule.name}`;
    const started = DateTime.toEpochMillis(yield* DateTime.now);
    const line = yield* toJson(event);
    const outcome = yield* runCommand(star.root, schedule.command, `${line}\n`);
    if (outcome.kind !== "failed") failing.delete(key);
    if (outcome.kind !== "silent") {
      const sent = yield* send(
        star,
        schedule,
        event.id,
        outcome.kind === "failed"
          ? { failed: outcome.error }
          : printed(schedule, started, outcome.output),
      );
      yield* writeRecord(star, schedule.name, Date.parse(event.time), sent);
      // Read back for the card on the next tick.
      stale = true;
      // Untold, it is told at the next try: every later changeset waits on this one.
      if (outcome.kind === "failed" && !failing.has(key))
        if (yield* tellFailing(star, schedule, event.id, outcome.error)) failing.add(key);
      if (sent.result === "failed") return yield* Effect.fail("held" as const);
    }
    yield* writeCursor(star, schedule, event.id);
  });

  /** Tells a schedule's channel its place in monore is lost, then drops it: the next subscription starts from now. */
  const losePlace = Effect.fn("Schedules.losePlace")(function* (
    star: Star,
    schedule: ChangesetSchedule,
    lost: CursorLost,
  ) {
    const cursor = yield* readCursor(star, schedule);
    if (cursor === undefined)
      return yield* Effect.die(new Error("A schedule lost a cursor it does not have."));
    yield* deliver({
      star,
      text: `\`${SCHEDULES_DIRECTORY}/${schedule.name}.md\` lost its place in monore. ${lost.message}`,
      from: aboutSchedule(schedule.name),
      key: `schedule-place-lost:${schedule.name}:${cursor}`,
      to: schedule.to,
      sender: "plugin",
    });
    yield* fs.remove(cursorFile(star, schedule.name));
  });

  /** A schedule's life while it follows monore: from its cursor, one changeset at a time. */
  const follow = (its: Followed) =>
    Effect.gen(function* () {
      const { schedule } = its;
      const ended = yield* changes
        .subscribe({
          star: its.star,
          directory: runsFolder(its.star, schedule.name),
          filter: { under: schedule.under },
          cursor: yield* readCursor(its.star, schedule),
        })
        .pipe(
          Stream.runForEach((told) =>
            "_tag" in told
              ? writeCursor(its.star, schedule, told.id)
              : passChangeset(its.star, schedule, told),
          ),
          Effect.as("ended" as const),
          Effect.catchIf((error) => error === "held", Effect.succeed),
          Effect.catchTag("CursorLost", Effect.succeed),
        );
      // Subscribed again at once: from now is the moment the cursor is dropped.
      if (typeof ended === "string") yield* Effect.sleep(RETRY);
      else yield* losePlace(its.star, schedule, ended);
    }).pipe(
      Effect.catchCauseIf(notInterrupted, (cause) =>
        Effect.logWarning("A Star's schedule could not follow monore.", {
          starId: its.star.id,
          schedule: its.schedule.name,
          cause,
        }).pipe(Effect.andThen(Effect.sleep(RETRY))),
      ),
      Effect.forever,
    );

  /** Starts what the files last read ask for, again where a file's text changed, and ends the rest; all of it where this server fires none. */
  const followChanges = Effect.fn("Schedules.followChanges")(function* (fires: boolean) {
    const wanted = new Map<string, Followed>();
    if (fires)
      for (const { star, files } of known)
        for (const { name, text, parsed, problem } of files)
          if (parsed.ok && problem === null && parsed.schedule.under !== undefined)
            wanted.set(`${star.id}:${name}`, { star, schedule: parsed.schedule, text });
    for (const [key, { its, fiber }] of followed) {
      const next = wanted.get(key);
      if (next?.text === its.text) {
        its.star = next.star;
        wanted.delete(key);
      } else {
        followed.delete(key);
        yield* Fiber.interrupt(fiber);
      }
    }
    for (const [key, its] of wanted)
      followed.set(key, { its, fiber: yield* Effect.forkIn(follow(its), scope) });
  });

  /** Tells the Star once per content why a file of its schedules will not run. */
  const tell = Effect.fn("Schedules.tell")(function* (star: Star, file: ScheduleFile, why: string) {
    const hash = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(file.text));
    const key = `schedule-problem:${file.name}:${hash.slice(0, 16)}`;
    if (told.has(`${star.id}:${key}`)) return;
    told.add(`${star.id}:${key}`);
    yield* deliver({
      star,
      text: `\`${SCHEDULES_DIRECTORY}/${file.name}.md\` will not run: ${why}. Fix the file or delete it; Pult tells you once per content.`,
      from: aboutSchedule(file.name),
      key,
      // A file that is no schedule names no channel: the default channel's.
      sender: "plugin",
    }).pipe(
      Effect.catchCauseIf(notInterrupted, (cause) =>
        Effect.logWarning("Could not tell a Star its schedule is none.", {
          starId: star.id,
          schedule: file.name,
          cause,
        }),
      ),
    );
  });

  /**
   * Fires each latest due run with no record that came due since its file changed, and tells each
   * problem; then runs the due watchers' commands at once, the pass waiting for them.
   */
  const fireDue = Effect.fn("Schedules.fireDue")(function* (now: number) {
    let fired = false;
    const watchers: Array<{ star: Star; schedule: TimedSchedule; command: string; due: number }> =
      [];
    for (const { star, files } of known)
      for (const file of files)
        yield* Effect.gen(function* () {
          if (!file.parsed.ok) return yield* tell(star, file, file.parsed.problem);
          if (file.problem !== null) return yield* tell(star, file, file.problem);
          const passed = passedProblem(file);
          if (passed !== undefined) return yield* tell(star, file, passed);
          const schedule = file.parsed.schedule;
          if (schedule.under !== undefined) return;
          const due = latestDue(schedule, now);
          if (due === undefined || due < file.floor || file.runs.has(runFileName(due))) return;
          if (unrecorded.has(runKey(star, file.name, due))) return;
          if (schedule.command !== undefined) {
            if (ran.get(`${star.id}:${file.name}`) !== due)
              watchers.push({ star, schedule, command: schedule.command, due });
            return;
          }
          fired = true;
          yield* fireMessage(star, schedule, due);
        }).pipe(
          Effect.catchCauseIf(notInterrupted, (cause) =>
            Effect.logWarning("Could not run a Star's schedule.", {
              starId: star.id,
              schedule: file.name,
              cause,
            }),
          ),
        );
    const watched = yield* Effect.forEach(
      watchers,
      ({ star, schedule, command, due }) =>
        watch(star, schedule, command, due).pipe(
          Effect.catchCauseIf(notInterrupted, (cause) =>
            Effect.as(
              Effect.logWarning("Could not run a Star's schedule.", {
                starId: star.id,
                schedule: schedule.name,
                cause,
              }),
              false,
            ),
          ),
        ),
      { concurrency: "unbounded" },
    );
    return fired || watched.includes(true);
  });

  const earliestAfter = (now: number) => {
    const dues = known.flatMap(({ files }) =>
      files.flatMap((file) => {
        const due =
          file.problem === null && file.parsed.ok && file.parsed.schedule.under === undefined
            ? nextDue(file.parsed.schedule, now)
            : undefined;
        return due === undefined ? [] : [due];
      }),
    );
    return dues.length === 0 ? undefined : Math.min(...dues);
  };

  const pass = Effect.gen(function* () {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const due = earliestDue !== undefined && now >= earliestDue;
    const backstop = readAt === undefined || now - readAt >= BACKSTOP_MS;
    // The directory is missing until a first Star is made: until a watch runs, each tick looks for it.
    const unwatched = !watching && (yield* fs.exists(stars.directory));
    // A `schedules-off` set ends what follows monore on the next tick, not at the next read.
    if (followed.size > 0 && !(yield* firing)) yield* followChanges(false);
    if (!stale && !due && !backstop && !unwatched) return;
    // Cleared before the read, so a change the watch tells of meanwhile reads again.
    stale = false;
    readAt = now;
    if (unwatched) yield* subscribe;
    yield* read;
    // A run fired: its record is read back on the next tick.
    const fires = yield* firing;
    yield* followChanges(fires);
    if (fires && (yield* fireDue(now))) stale = true;
    earliestDue = earliestAfter(now);
  }).pipe(
    Effect.catchCauseIf(notInterrupted, (cause) =>
      Effect.logWarning("Could not look at the Stars' schedules.", { cause }),
    ),
    Effect.withSpan("Schedules.pass"),
  );
  yield* scheduler.register("pult-schedules", pass);

  const viewOf = (
    star: Pick<Star, "id" | "defaultChannel">,
    now: number,
  ): ReadonlyArray<ScheduleView> =>
    (known.find((each) => each.star.id === star.id)?.files ?? []).map((file) => {
      const last = file.last;
      if (!file.parsed.ok)
        return {
          name: file.name,
          title: null,
          path: file.path,
          rule: null,
          kind: null,
          timezone: null,
          channel: null,
          next: null,
          spent: false,
          problem: file.parsed.problem,
          last,
        };
      const schedule = file.parsed.schedule;
      if (schedule.under !== undefined)
        return {
          name: file.name,
          title: schedule.title ?? null,
          path: file.path,
          rule: `on changes under ${schedule.under}, runs ${schedule.command}`,
          kind: "changeset",
          timezone: schedule.timezone,
          channel: schedule.to ?? star.defaultChannel,
          next: null,
          spent: false,
          problem: file.problem,
          last,
        };
      const passed = file.problem ?? passedProblem(file);
      const latest = latestDue(schedule, now);
      const next = nextDue(schedule, now);
      return {
        name: file.name,
        title: schedule.title ?? null,
        path: file.path,
        rule:
          schedule.command === undefined
            ? ruleInWords(schedule.rule)
            : `${ruleInWords(schedule.rule)}, runs ${schedule.command}`,
        kind: schedule.rule.kind,
        timezone: schedule.timezone,
        channel: schedule.to ?? star.defaultChannel,
        next: passed !== undefined || next === undefined ? null : iso(next),
        spent:
          schedule.rule.kind === "once" &&
          latest !== undefined &&
          file.runs.has(runFileName(latest)),
        problem: passed ?? null,
        last,
      };
    });

  const withSchedules: Schedules["withSchedules"] = Effect.fn("Schedules.withSchedules")(
    function* (view) {
      if (stale)
        yield* read.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not read the Stars' schedules.", { cause }),
          ),
        );
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      return {
        ...view,
        stars: view.stars.map((star) => ({ ...star, schedules: viewOf(star, now) })),
      };
    },
  );

  return { firing, withSchedules } satisfies Schedules;
});
