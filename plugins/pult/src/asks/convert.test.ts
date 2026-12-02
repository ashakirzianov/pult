import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";

import { Effect, FileSystem, Path } from "../host.ts";
import { convertRecords } from "./convert.ts";

const POSTED = "2026-11-20T09:30:15.250Z";
const star = { star: "vega-id", channel: "main" };

/** The old records, a kind each, and what they need on the disk: `record` each one's, `pages` Pult's. */
const oldAsks = (named: string) => ({
  records: [
    // Posted with `text`, before records kept it: its page holds only the text.
    {
      id: "0000000a",
      title: "Which tea?",
      poster: star,
      file: "/elsewhere/0000000a.md",
      kept: true,
      posted: POSTED,
      replied: null,
      snoozedUntil: "2026-12-24T09:00:00.000Z",
      settled: null,
      replies: ["Green", 'The "black" one'],
    },
    // Posted with `file`, replied to from before comments, by a thread.
    {
      id: "0000000b",
      title: "Read the plan",
      poster: { thread: "thread:1" },
      file: named,
      kept: false,
      posted: POSTED,
      replied: "2026-11-20T10:00:00.000Z",
      snoozedUntil: null,
      settled: null,
      replyKey: "ask-reply:0000000b:key",
    },
    // Posted with `text`, with comments and citations, its poster's answer last.
    {
      id: "0000000c",
      title: "Where to plant it?",
      poster: star,
      file: "/elsewhere/0000000c.md",
      kept: true,
      posted: "2026-11-20T09:33:00.000Z",
      replied: null,
      snoozedUntil: null,
      settled: null,
      replyKey: null,
      text: "# Where to plant it?\n\nBy the wall.",
      comments: [
        {
          by: "user",
          at: "2026-11-20T09:31:00.400Z",
          text: "See [a.ts L1](t3-context://v1/review-comment/c1)\n[Assistant quote](t3-citation://v1/x)\nBoth?",
          citations: [
            {
              marker: "[a.ts L1](t3-context://v1/review-comment/c1)",
              source: { file: "/garden/a.ts", lines: "L1", language: "ts" },
              quote: "plant(wall);",
              comment: "Why here?",
            },
            {
              marker: "[Assistant quote](t3-citation://v1/x)",
              source: { thread: "thread:1", message: "m1" },
              quote: "It is sunny.",
            },
          ],
        },
        { by: "poster", at: "2026-11-20T09:33:00.000Z", text: "Both, then?\n" },
      ],
    },
    // Posted with `file`, settled long ago with a closing comment.
    {
      id: "0000000d",
      title: "Old one",
      poster: star,
      file: "/gone/list.csv",
      kept: false,
      posted: "2026-10-01T09:00:00.000Z",
      replied: null,
      snoozedUntil: null,
      settled: "2026-10-02T09:00:00.000Z",
      comments: [
        { by: "poster", at: "2026-10-02T09:00:00.000Z", text: "Done without it.", closing: true },
      ],
    },
    // Posted with a Markdown file since gone, whose page holds the last copy of its text.
    {
      id: "0000000e",
      title: "Notes",
      poster: star,
      file: "/gone/notes.md",
      kept: false,
      posted: POSTED,
      replied: "2026-11-21T08:00:00.100Z",
      snoozedUntil: null,
      settled: "2026-11-21T08:05:00.000Z",
      comments: [
        { by: "user", at: "2026-11-21T08:00:00.100Z", text: "Yes" },
        { by: "poster", at: "2026-11-21T08:05:00.000Z", text: "Done.", closing: true },
      ],
    },
    // The same, its page from before pages held a copy.
    {
      id: "0000000f",
      title: "Older notes",
      poster: star,
      file: "/gone/older.md",
      kept: false,
      posted: POSTED,
      replied: "2026-11-21T08:00:00.100Z",
      snoozedUntil: null,
      settled: null,
      comments: [{ by: "user", at: "2026-11-21T08:00:00.100Z", text: "Yes" }],
    },
  ],
  pages: {
    "0000000a": "# Which tea?\n\nGreen or black.\n",
    "0000000c": "# Where to plant it?\n\nBy the wall.\n\n---\n\n## User, 2026-11-20 09:31 UTC\n",
    "0000000d": "Context: `/gone/list.csv`\n\n---\n",
    // Its text has a rule and a heading as the page's own.
    "0000000e":
      "Context: `/gone/notes.md`\n\n# Notes\n\n---\n\n## User, 2026-11-21 08:00 UTC\n\nYes\n\nMore.\n\n---\n\n## User, 2026-11-21 08:00 UTC\n\nYes\n\n## Agent, settling, 2026-11-21 08:05 UTC\n\nDone.\n",
    "0000000f": "Context: `/gone/older.md`\n\n---\n\n## User, 2026-11-21 08:00 UTC\n\nYes\n",
  },
});

/** A server's records and asks folder before the cutover, in a folder of their own. */
const before = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "pult-convert-" }));
  const records = path.join(tmp, "data", "asks");
  const folder = path.join(tmp, "asks");
  const named = path.join(tmp, "plan.md");
  yield* fs.makeDirectory(records, { recursive: true });
  yield* fs.makeDirectory(folder);
  yield* fs.writeFileString(named, "---\nstatus: draft\n---\n\n# The plan\n\nStep one.\n");
  const old = oldAsks(named);
  for (const record of old.records)
    yield* fs.writeFileString(path.join(records, `${record.id}.json`), JSON.stringify(record));
  for (const [id, text] of Object.entries(old.pages))
    yield* fs.writeFileString(path.join(folder, `${id}.md`), text);
  /** Every file under `tmp`, by its path there, but a folder's name alone. */
  const files = Effect.gen(function* () {
    const held: Record<string, string> = {};
    for (const name of (yield* fs.readDirectory(tmp, { recursive: true })).toSorted()) {
      const file = path.join(tmp, name);
      if ((yield* fs.stat(file)).type === "File")
        held[name] = (yield* fs.readFileString(file)).replaceAll(tmp, "<tmp>");
    }
    return held;
  });
  return { fs, path, records, folder, named, files };
});

/** The disk until its `stop`th change, which a file's write leaves half done; every later one dies, as the server has. */
const stoppingAt = (fs: FileSystem.FileSystem, stop: number) => {
  let changes = 0;
  const dead = Effect.die(new Error("the server stopped"));
  const change = <A, E>(
    whole: Effect.Effect<A, E>,
    half: Effect.Effect<unknown, E> = Effect.void,
  ) =>
    Effect.suspend(() => {
      changes++;
      return changes < stop ? whole : changes === stop ? Effect.andThen(half, dead) : dead;
    });
  const stopping: FileSystem.FileSystem = {
    ...fs,
    makeDirectory: (...args) => change(fs.makeDirectory(...args)),
    writeFileString: (file, text, options) =>
      change(
        fs.writeFileString(file, text, options),
        fs.writeFileString(file, text.slice(0, text.length / 2), options),
      ),
    rename: (...args) => change(fs.rename(...args)),
    remove: (...args) => change(fs.remove(...args)),
  };
  return { stopping, reached: () => changes >= stop };
};

it.layer(NodeServices.layer)("convertRecords", (it) => {
  it.effect("writes each kind of old ask as a folder, then removes its page and its record", () =>
    Effect.gen(function* () {
      const { records, folder, named, files, fs } = yield* before;
      expect(yield* convertRecords(records, folder)).toBe(6);
      expect(yield* files).toMatchInlineSnapshot(`
        {
          "asks/0000000a.ask/bundle.md": "# Which tea?

        Green or black.
        ",
          "asks/0000000a.ask/state.yaml": "title: "Which tea?"
        star: "vega-id"
        channel: "main"
        waiting-on: user
        opened: "2026-11-20T09:30:15.250Z"
        posted: "2026-11-20T09:30:15.250Z"
        snoozed-until: "2026-12-24T09:00:00.000Z"
        replies: ["Green","The \\"black\\" one"]
        ",
          "asks/0000000b.ask/bundle.md": "Context: \`<tmp>/plan.md\`

        # The plan

        Step one.",
          "asks/0000000b.ask/state.yaml": "title: "Read the plan"
        thread: "thread:1"
        waiting-on: poster
        opened: "2026-11-20T09:30:15.250Z"
        posted: "2026-11-20T09:30:15.250Z"
        reply-key: "ask-reply:0000000b:key"
        ",
          "asks/0000000c.ask/bundle.md": "# Where to plant it?

        By the wall.",
          "asks/0000000c.ask/comments/2026-11-20T093100Z-user.md": "See 

        > \`/garden/a.ts\` · L1
        >
        > \`\`\`ts
        > plant(wall);
        > \`\`\`

        Why here?

        > A message in the thread
        >
        > It is sunny.

        Both?",
          "asks/0000000c.ask/comments/2026-11-20T093300Z-poster.md": "Both, then?",
          "asks/0000000c.ask/state.yaml": "title: "Where to plant it?"
        star: "vega-id"
        channel: "main"
        waiting-on: user
        opened: "2026-11-20T09:31:00.400Z"
        posted: "2026-11-20T09:33:00.000Z"
        ",
          "asks/0000000d.ask/bundle.md": "Context: \`/gone/list.csv\`",
          "asks/0000000d.ask/comments/2026-10-02T090000Z-poster.md": "Done without it.",
          "asks/0000000d.ask/state.yaml": "title: "Old one"
        star: "vega-id"
        channel: "main"
        waiting-on: user
        opened: "2026-10-01T09:00:00.000Z"
        posted: "2026-10-01T09:00:00.000Z"
        settled: "2026-10-02T09:00:00.000Z"
        ",
          "asks/0000000e.ask/bundle.md": "Context: \`/gone/notes.md\`

        # Notes

        ---

        ## User, 2026-11-21 08:00 UTC

        Yes

        More.",
          "asks/0000000e.ask/comments/2026-11-21T080000Z-user.md": "Yes",
          "asks/0000000e.ask/comments/2026-11-21T080500Z-poster.md": "Done.",
          "asks/0000000e.ask/state.yaml": "title: "Notes"
        star: "vega-id"
        channel: "main"
        waiting-on: poster
        opened: "2026-11-20T09:30:15.250Z"
        posted: "2026-11-20T09:30:15.250Z"
        settled: "2026-11-21T08:05:00.000Z"
        ",
          "asks/0000000f.ask/bundle.md": "Context: \`/gone/older.md\`",
          "asks/0000000f.ask/comments/2026-11-21T080000Z-user.md": "Yes",
          "asks/0000000f.ask/state.yaml": "title: "Older notes"
        star: "vega-id"
        channel: "main"
        waiting-on: poster
        opened: "2026-11-20T09:30:15.250Z"
        posted: "2026-11-20T09:30:15.250Z"
        ",
          "plan.md": "---
        status: draft
        ---

        # The plan

        Step one.
        ",
        }
      `);
      // A second run, or a server with none, has nothing to do; the named file was never Pult's.
      const converted = yield* files;
      expect(yield* convertRecords(records, folder)).toBe(0);
      expect(yield* convertRecords(`${records}-none`, folder)).toBe(0);
      expect(yield* files).toEqual(converted);
      expect(yield* fs.exists(named)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("stopped at any change to the disk, loses nothing, and the next run finishes it", () =>
    Effect.gen(function* () {
      const whole = yield* before;
      yield* convertRecords(whole.records, whole.folder);
      const expected = yield* whole.files;
      let stops = 0;
      for (let stop = 1; ; stop++) {
        const reached = yield* Effect.gen(function* () {
          const { records, folder, files, fs, path } = yield* before;
          const disk = stoppingAt(fs, stop);
          yield* convertRecords(records, folder).pipe(
            Effect.provideService(FileSystem.FileSystem, disk.stopping),
          );
          if (!disk.reached()) return false;
          const left = yield* files;
          for (const id of [
            "0000000a",
            "0000000b",
            "0000000c",
            "0000000d",
            "0000000e",
            "0000000f",
          ]) {
            const place = path.join(folder, `${id}.ask`);
            const finished = yield* fs.exists(place);
            // Whole in its place, or still whole as it was.
            if (finished)
              for (const [name, text] of Object.entries(expected))
                if (name.startsWith(`asks/${id}.ask/`)) expect(left[name]).toBe(text);
            if (!finished) {
              expect(left).toHaveProperty([`data/asks/${id}.json`]);
              if (id !== "0000000b") expect(left).toHaveProperty([`asks/${id}.md`]);
            }
            // The server went on between the stop and the next run: a turn since is not lost.
            if (finished)
              yield* fs.writeFileString(
                path.join(place, "comments", "2026-12-02T100000Z-user.md"),
                "Since",
              );
          }
          const since = Object.keys(yield* files).filter((name) =>
            name.endsWith("2026-12-02T100000Z-user.md"),
          );
          yield* convertRecords(records, folder);
          expect(yield* files).toEqual({
            ...expected,
            ...Object.fromEntries(since.map((name) => [name, "Since"])),
          });
          return true;
        }).pipe(Effect.scoped);
        if (!reached) break;
        stops++;
      }
      // Each folder's clearing, making, files and renaming, then each page's and record's removal.
      expect(stops).toBe(6 * 4 + 6 + 6 + 6 * 2);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a record it cannot convert as it is, and converts the others", () =>
    Effect.gen(function* () {
      const { records, folder, fs, path } = yield* before;
      yield* fs.writeFileString(path.join(records, "broken.json"), "{");
      // Two comments of one author in one second: one turn's file cannot be both.
      const file = path.join(records, "0000000c.json");
      const record = JSON.parse(yield* fs.readFileString(file));
      record.comments.push({ ...record.comments[1], at: "2026-11-20T09:33:00.900Z" });
      yield* fs.writeFileString(file, JSON.stringify(record));
      expect(yield* convertRecords(records, folder)).toBe(5);
      expect((yield* fs.readDirectory(records)).toSorted()).toEqual([
        "0000000c.json",
        "broken.json",
      ]);
      expect(yield* fs.exists(path.join(folder, "0000000c.md"))).toBe(true);
      expect(yield* fs.exists(path.join(folder, "0000000c.ask"))).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a record whose file is gone and whose page is missing or not its own", () =>
    Effect.gen(function* () {
      const page = oldAsks("").pages["0000000e"];
      const heading = "## Agent, settling,";
      for (const other of [
        undefined,
        `${page}\nMore.\n`,
        page.replace(heading, "## Agent,"),
        page.replace("notes.md`", "notes.md` too"),
        page.replace("/gone/notes.md", "/gone/other.md"),
      ]) {
        yield* Effect.gen(function* () {
          const { records, folder, fs, path, files } = yield* before;
          const pageFile = path.join(folder, "0000000e.md");
          if (other === undefined) yield* fs.remove(pageFile);
          else yield* fs.writeFileString(pageFile, other);
          const record = yield* fs.readFileString(path.join(records, "0000000e.json"));
          expect(yield* convertRecords(records, folder)).toBe(5);
          const left = yield* files;
          expect(left["data/asks/0000000e.json"]).toBe(record);
          expect(left["asks/0000000e.md"]).toBe(other);
          expect(yield* fs.exists(path.join(folder, "0000000e.ask"))).toBe(false);
        }).pipe(Effect.scoped);
      }
    }),
  );
});
