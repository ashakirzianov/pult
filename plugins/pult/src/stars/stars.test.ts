import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { type ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as TestClock from "effect/testing/TestClock";

import { RETIRED_ASKS_NOTICE, tellRetiredAsks } from "./retiredAsks.ts";
import { Effect, FileSystem, Layer, Path } from "../host.ts";
import { AGENTS_TEXT, AGENTS_VERSION } from "./agents.ts";
import { headText, recordText } from "./record.ts";
import { type Channel, channelTag } from "./channels.ts";
import type { Delivery } from "./deliver.ts";
import * as Stars from "./stars.ts";
import { at, fakeServer, run, userMessage } from "./testing.ts";

/** The Stars over a fake server; `runPass` runs the pass a minute after the last, as the scheduler's tick would. */
const harness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* fakeServer;
  const stars = yield* Stars.make.pipe(Effect.provide(server.layer));
  const write = (file: string, text: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, text);
    });
  const read = (file: string) => fs.readFileString(file);
  const runPass = Effect.andThen(TestClock.adjust("1 minute"), server.runPass);
  return { ...server, stars, fs, path, write, read, runPass };
}).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)));
type Harness = Effect.Success<typeof harness>;

/** An open channel as the view serves it, by its slug. */
const servedChannel = (view: Stars.StarsView["stars"][number] | undefined, slug: Channel) =>
  view?.channels.find((each) => each.slug === slug);

const fields = (id: string, name: string) =>
  ({
    id,
    name,
    description: "",
    tint: "amber",
    created: "2026-11-10T12:00:00.000Z",
    defaultChannel: "main",
  }) as const;
const record = (id: string, name = "") => recordText(fields(id, name));
/** A bundle's head as the plugin writes it, with `body` after its front matter. */
const head = (id: string, name = "", body = "") => headText(fields(id, name)) + body;

describe("starsDirectory", () => {
  it.effect(
    "is beside the server's home, or under its state for a dev run on the default home",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const directory = (baseDir: string, state: string) =>
          Stars.starsDirectory({ baseDir, stateDir: path.join(baseDir, state) }, "/Users/a", path);
        assert.strictEqual(yield* directory("/Users/a/.t3", "userdata"), "/Users/a/.pult/stars");
        assert.strictEqual(
          yield* directory("/repos/pult/wt/.t3", "userdata"),
          "/repos/pult/wt/.pult/stars",
        );
        assert.strictEqual(yield* directory("/Users/a/.t3", "dev"), "/Users/a/.t3/dev/.pult/stars");
        assert.strictEqual(
          yield* directory("/Users/a/scratch/.t3", "userdata"),
          "/Users/a/scratch/.pult/stars",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses the live install's Stars to a home directly under ~ other than ~/.t3", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const refused = yield* Effect.flip(
        Stars.starsDirectory(
          { baseDir: "/Users/a/t3-scratch", stateDir: "/Users/a/t3-scratch/userdata" },
          "/Users/a",
          path,
        ),
      );
      assert.strictEqual(refused._tag, "LiveStarsRefused");
      assert.strictEqual(refused.directory, "/Users/a/.pult/stars");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("finding", () => {
  it.effect("is a project rooted in a folder of the directory that holds a record", () =>
    Effect.gen(function* () {
      const h = yield* harness;
      const root = h.path.join(h.directory, "vega");
      yield* h.write(h.path.join(root, ".pult/star.yaml"), record("vega-id", "Vega"));
      yield* h.projects.service.create({
        projectId: ProjectId.make("p-vega"),
        title: "Vega",
        workspaceRoot: root,
      });
      // Elsewhere, or without a record: no Star.
      const elsewhere = h.path.join(h.tmp, "repos", "star");
      yield* h.write(h.path.join(elsewhere, ".pult/star.yaml"), record("other-id"));
      yield* h.projects.service.create({
        projectId: ProjectId.make("p-else"),
        title: "x",
        workspaceRoot: elsewhere,
      });
      const plain = h.path.join(h.directory, "plain");
      yield* h.fs.makeDirectory(plain, { recursive: true });
      yield* h.projects.service.create({
        projectId: ProjectId.make("p-plain"),
        title: "x",
        workspaceRoot: plain,
      });
      // The new form beside it: a bundle `<name>.star` of `.pult` itself, its head's front matter the record,
      // whose default channel is `main` whatever the head says.
      const bundle = h.path.join(h.stars.bundleDirectory, "lyra.star");
      yield* h.write(
        h.path.join(bundle, "bundle.md"),
        head("lyra-id", "Lyra").replace("---\n", '---\ndefault-channel: "work"\n') + "# Lyra\n",
      );
      yield* h.projects.service.create({
        projectId: ProjectId.make("p-lyra"),
        title: "Lyra",
        workspaceRoot: bundle,
      });
      // No bundle without the suffix, nor a bundle of the old directory, nor a head with no front matter.
      for (const [folder, text] of [
        [h.path.join(h.stars.bundleDirectory, "asks"), head("asks-id")],
        [h.path.join(h.directory, "old.star"), head("old-id")],
        [h.path.join(h.stars.bundleDirectory, "bare.star"), 'id: "bare-id"\n'],
      ] as const) {
        yield* h.write(h.path.join(folder, "bundle.md"), text);
        yield* h.projects.service.create({
          projectId: ProjectId.make(`p-${h.path.basename(folder)}`),
          title: "x",
          workspaceRoot: folder,
        });
      }

      const stars = yield* h.stars.list;
      assert.deepStrictEqual(stars, [
        {
          id: "vega-id",
          name: "Vega",
          description: "",
          tint: "amber",
          created: "2026-11-10T12:00:00.000Z",
          defaultChannel: "main",
          root,
          projectId: ProjectId.make("p-vega"),
          form: "folder",
        },
        {
          id: "lyra-id",
          name: "Lyra",
          description: "",
          tint: "amber",
          created: "2026-11-10T12:00:00.000Z",
          defaultChannel: "main",
          root: bundle,
          projectId: ProjectId.make("p-lyra"),
          form: "bundle",
        },
      ]);
      assert.strictEqual((yield* h.stars.get("vega-id"))?.root, root);
      assert.strictEqual(yield* h.stars.get("Vega"), undefined);
      // Both forms' projects are hidden from a page, as is the asks folder's, and nothing elsewhere.
      assert.sameMembers(
        [...(yield* h.stars.view).hidden],
        ["p-vega", "p-plain", "p-lyra", "p-asks", "p-old.star", "p-bare.star"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("finds no Star in two folders carrying one id, nor in a layout before star.yaml", () =>
    Effect.gen(function* () {
      const h = yield* harness;
      for (const folder of ["a", "b"]) {
        const root = h.path.join(h.directory, folder);
        yield* h.write(h.path.join(root, ".pult/star.yaml"), record("twin"));
        yield* h.projects.service.create({
          projectId: ProjectId.make(`p-${folder}`),
          title: "Star",
          workspaceRoot: root,
        });
      }
      const legacy = h.path.join(h.directory, "legacy");
      yield* h.write(
        h.path.join(legacy, "AGENTS.md"),
        `---\n${record("legacy-id")}---\n\n# Star\n`,
      );
      yield* h.projects.service.create({
        projectId: ProjectId.make("p-legacy"),
        title: "Star",
        workspaceRoot: legacy,
      });
      assert.deepStrictEqual(yield* h.stars.list, []);
      // Every project in a `.pult/stars` folder is still hidden from a page.
      assert.sameMembers([...(yield* h.stars.view).hidden], ["p-a", "p-b", "p-legacy"]);
    }).pipe(Effect.scoped),
  );
});

describe("creation", () => {
  /** The template Star in the plugin's source, which a server run from source copies. */
  const template = new URL("../watchers/generic.star", import.meta.url).pathname;
  /** Every file under `root`, by its path there, with its text. */
  const filesUnder = (h: Harness, root: string) =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      for (const name of yield* h.fs.readDirectory(root, { recursive: true }))
        if ((yield* h.fs.stat(h.path.join(root, name))).type === "File")
          files.set(name, yield* h.read(h.path.join(root, name)));
      return files;
    });

  it.effect(
    "copies the template into a fresh bundle, makes main, stamps the head last, and under ifNone answers the one there",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-08T12:00:00.000Z"));
        const h = yield* harness;
        const made: Array<[Channel, string]> = [];
        // Each channel made is recorded with the Star's head as it was then: not yet a record.
        const ensureChannel = (slug: Channel) =>
          Effect.map(
            Effect.flatMap(h.stars.list, (stars) =>
              Effect.forEach(stars, (star) => h.read(h.path.join(star.root, "bundle.md"))),
            ),
            (heads) => {
              made.push([slug, heads.join("")]);
            },
          ).pipe(Effect.orDie);
        const first = yield* h.stars.create({ ifNone: true, ensureChannel });
        assert.strictEqual(first.root, h.path.join(h.stars.bundleDirectory, "star.star"));
        assert.deepStrictEqual(
          [first.form, first.name, first.created, first.defaultChannel],
          ["bundle", "Star", "2026-12-08T12:00:00.000Z", "main"],
        );
        // The template as it stands, its head stamped with the id, the time and the name, the rest kept.
        const copied = yield* filesUnder(h, first.root);
        const shipped = yield* filesUnder(h, template);
        const head = shipped.get("bundle.md") ?? "";
        assert.include(head, 'id: ""');
        assert.include(head, 'created: ""');
        assert.include(head, 'name: ""');
        assert.deepStrictEqual(
          copied,
          new Map([
            ...shipped,
            [
              "bundle.md",
              head
                .replace('id: ""', `id: ${JSON.stringify(first.id)}`)
                .replace('created: ""', `created: "2026-12-08T12:00:00.000Z"`)
                .replace('name: ""', 'name: "Star"'),
            ],
          ]),
        );
        // Its default channel made while no Star was there, before the head.
        assert.deepStrictEqual(made, [["main", ""]]);
        assert.deepStrictEqual(h.projects.shells[0], {
          ...h.projects.shells[0]!,
          title: "Star",
          workspaceRoot: first.root,
          projectIcon: { kind: "emoji", emoji: "🌟" },
        });

        assert.strictEqual((yield* h.stars.create({ ifNone: true, ensureChannel })).id, first.id);
        const second = yield* h.stars.create({ ifNone: false, ensureChannel });
        assert.strictEqual(second.root, h.path.join(h.stars.bundleDirectory, "star-2.star"));
        assert.notStrictEqual(second.id, first.id);
        assert.strictEqual(made.length, 2);
        assert.sameMembers(
          (yield* h.stars.list).map((star) => star.id),
          [first.id, second.id],
        );
        // Nothing of the old form is made.
        assert.isFalse(yield* h.fs.exists(h.directory));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "names a named Star's bundle after it, then -2 where it is taken, and ifNone answers the oldest Star of either form",
    () =>
      Effect.gen(function* () {
        const h = yield* harness;
        const ensureChannel = () => Effect.void;
        const old = yield* h.oldStar(h.stars, "Vega");
        const vega = yield* h.stars.create({ ifNone: false, name: "Véga Lead", ensureChannel });
        assert.strictEqual(vega.root, h.path.join(h.stars.bundleDirectory, "vega-lead.star"));
        assert.strictEqual(vega.name, "Véga Lead");
        assert.include(yield* h.read(h.path.join(vega.root, "bundle.md")), 'name: "Véga Lead"');
        assert.strictEqual(
          h.projects.shells.find((shell) => shell.id === vega.projectId)?.title,
          "Véga Lead",
        );

        const again = yield* h.stars.create({ ifNone: false, name: "Vega lead", ensureChannel });
        assert.strictEqual(again.root, h.path.join(h.stars.bundleDirectory, "vega-lead-2.star"));
        const answered = yield* h.stars.create({
          ifNone: true,
          name: "Sirius",
          ensureChannel: () => Effect.die(new Error("nothing is made under ifNone")),
        });
        assert.strictEqual(answered.id, old.id);
      }).pipe(Effect.scoped),
  );

  it.effect("never creates over anything at a folder's path", () =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* h.write(h.path.join(h.stars.bundleDirectory, "star.star", "notes.md"), "mine");
      const star = yield* h.stars.create({ ifNone: true, ensureChannel: () => Effect.void });
      assert.strictEqual(star.root, h.path.join(h.stars.bundleDirectory, "star-2.star"));
      assert.deepStrictEqual(
        yield* h.fs.readDirectory(h.path.join(h.stars.bundleDirectory, "star.star")),
        ["notes.md"],
      );
    }).pipe(Effect.scoped),
  );
});

describe("upkeep", () => {
  it.effect(
    "adopts a folder with a record, keeps AGENTS.md and the title up, and does it once",
    () =>
      Effect.gen(function* () {
        const h = yield* harness;
        const arrived = h.path.join(h.directory, "arrived");
        yield* h.write(h.path.join(arrived, ".pult/star.yaml"), record("arrived-id", "Vega"));
        const older = h.path.join(h.directory, "older");
        yield* h.write(h.path.join(older, ".pult/star.yaml"), record("older-id"));
        yield* h.write(
          h.path.join(older, "AGENTS.md"),
          `<!-- pult-agents-md: ${AGENTS_VERSION - 1} -->\n`,
        );
        yield* h.projects.service.create({
          projectId: ProjectId.make("p-older"),
          title: "Old name",
          workspaceRoot: older,
        });
        const newer = h.path.join(h.directory, "newer");
        const newerText = `<!-- pult-agents-md: ${AGENTS_VERSION + 1} -->\n`;
        yield* h.write(h.path.join(newer, ".pult/star.yaml"), record("newer-id", "Sirius"));
        yield* h.write(h.path.join(newer, "AGENTS.md"), newerText);
        yield* h.projects.service.create({
          projectId: ProjectId.make("p-newer"),
          title: "Sirius",
          workspaceRoot: newer,
        });
        // A bundle that arrived (a clone, a hand-made one): adopted the same, with no `AGENTS.md` written.
        const bundle = h.path.join(h.stars.bundleDirectory, "lyra.star");
        yield* h.write(h.path.join(bundle, "bundle.md"), head("lyra-id", "Lyra"));
        // Nothing else `.pult` holds: a folder without the suffix, a dotted one, a head with no front matter, a file.
        for (const folder of ["asks", ".hidden.star", "bare.star"])
          yield* h.write(
            h.path.join(h.stars.bundleDirectory, folder, "bundle.md"),
            folder === "bare.star" ? 'id: "bare-id"\n' : head(`${folder}-id`),
          );
        yield* h.write(h.path.join(h.stars.bundleDirectory, "file.star"), head("file-id"));

        yield* h.stars.upkeep;
        yield* h.stars.upkeep;

        const lyra = h.projects.shells.filter((shell) => shell.workspaceRoot === bundle);
        assert.deepStrictEqual(
          lyra.map((shell) => [shell.title, shell.projectIcon]),
          [["Lyra", { kind: "emoji", emoji: "🌟" }]],
        );
        assert.deepStrictEqual(yield* h.fs.readDirectory(bundle), ["bundle.md"]);

        const adopted = h.projects.shells.filter((shell) => shell.workspaceRoot === arrived);
        assert.strictEqual(adopted.length, 1);
        assert.strictEqual(adopted[0]?.title, "Vega");
        assert.deepStrictEqual(adopted[0]?.projectIcon, { kind: "emoji", emoji: "🌟" });
        assert.strictEqual(yield* h.read(h.path.join(arrived, "AGENTS.md")), AGENTS_TEXT);
        assert.strictEqual(yield* h.read(h.path.join(older, "AGENTS.md")), AGENTS_TEXT);
        assert.strictEqual(yield* h.read(h.path.join(newer, "AGENTS.md")), newerText);
        assert.strictEqual(
          h.projects.shells.find((shell) => shell.id === "p-older")?.title,
          "Star",
        );
        assert.strictEqual(h.projects.shells.length, 4);
      }).pipe(Effect.scoped),
  );

  it.effect("rewrites a record's editable fields, keeping its other lines, and retitles", () =>
    Effect.gen(function* () {
      const h = yield* harness;
      const star = yield* h.oldStar(h.stars);
      const file = h.path.join(star.root, ".pult/star.yaml");
      yield* h.write(file, `${yield* h.read(file)}# the Star's own line\n`);
      const renamed = yield* h.stars.setRecord(star, {
        name: "Vega",
        description: "Coordinates the fleet",
        tint: "sky",
      });
      assert.deepStrictEqual(renamed, {
        ...star,
        name: "Vega",
        description: "Coordinates the fleet",
        tint: "sky",
      });
      assert.match(
        yield* h.read(file),
        /^name: "Vega"\ndescription: "Coordinates the fleet"\ntint: "sky"\ncreated: .*\ndefault-channel: "main"\n# the Star's own line\n$/m,
      );
      assert.strictEqual(h.projects.shells[0]?.title, "Vega");

      // A record that names another Star by now fails, and is left as it was.
      const other = record("other-id", "Other");
      yield* h.write(file, other);
      const refused = yield* Effect.flip(h.stars.setRecord(star, { name: "Lyra" }));
      assert.deepStrictEqual([refused._tag, refused.operation], ["StarsError", "write-record"]);
      assert.strictEqual(yield* h.read(file), other);

      // A bundle's record is its head's front matter, rewritten the same, its body kept.
      const bundle = yield* h.stars.create({ ifNone: false, ensureChannel: () => Effect.void });
      const headFile = h.path.join(bundle.root, "bundle.md");
      yield* h.write(headFile, `${yield* h.read(headFile)}# Notes\n\nThe Star's own text.\n`);
      const lyra = yield* h.stars.setRecord(bundle, { name: "Lyra", tint: "rose" });
      assert.deepStrictEqual(lyra, { ...bundle, name: "Lyra", tint: "rose" });
      assert.match(
        yield* h.read(headFile),
        /^---\nid: ".*"\nname: "Lyra"\ndescription: ""\ntint: "rose"\ncreated: ".*"\n---\n# Notes\n\nThe Star's own text\.\n$/u,
      );
      assert.strictEqual(
        h.projects.shells.find((shell) => shell.id === bundle.projectId)?.title,
        "Lyra",
      );
    }).pipe(Effect.scoped),
  );
});

describe("the pass", () => {
  it.effect(
    "settles a due conversation, leaves a held one, and keeps the transcripts of the settled",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
        const h = yield* harness;
        const star = yield* h.oldStar(h.stars);
        const folder = h.path.join(star.root, ".pult/channels/main/conversations/env-1");
        // Expired an hour ago, its one run finished.
        const due = h.threads.add(
          star.projectId,
          "due",
          {
            createdAt: at("2026-11-10T11:00:00.000Z"),
            promptCacheExpiresAt: at("2026-11-10T12:00:00.000Z"),
          },
          [run("due-run", "completed")],
        );
        const held = h.threads.add(
          star.projectId,
          "held",
          {
            createdAt: at("2026-11-10T12:30:00.000Z"),
            promptCacheExpiresAt: at("2026-11-10T12:00:00.000Z"),
          },
          [run("held-run", "running")],
        );
        // Settled, its transcript missing; and a work conversation's, in its channel's folder.
        h.threads.add(star.projectId, "ended", {
          createdAt: at("2026-11-10T09:00:00.000Z"),
          settledOverride: "settled",
          settledAt: at("2026-11-10T10:00:00.000Z"),
        });
        h.threads.add(star.projectId, "work-ended", {
          createdAt: at("2026-11-10T09:30:00.000Z"),
          settledOverride: "settled",
          settledAt: at("2026-11-10T10:30:00.000Z"),
          tags: [channelTag("work")],
        });

        yield* h.runPass;
        assert.deepStrictEqual(h.threads.settles, [due.shell.id]);
        assert.strictEqual(held.shell.settledOverride, null);
        const names = (yield* h.fs.readDirectory(folder)).toSorted();
        assert.deepStrictEqual(names, [
          "2026-11-10T09-00-00Z-ended.md",
          "2026-11-10T11-00-00Z-due.md",
        ]);
        assert.deepStrictEqual(
          yield* h.fs.readDirectory(
            h.path.join(star.root, ".pult/channels/work/conversations/env-1"),
          ),
          ["2026-11-10T09-30-00Z-work-ended.md"],
        );
        const dueFile = h.path.join(folder, "2026-11-10T11-00-00Z-due.md");
        assert.match(yield* h.read(dueFile), /^ended: "2026-11-10T13:01:00.000Z"$/m);
        assert.match(yield* h.read(dueFile), /^environment: "MacBook"$/m);

        // Written ones are left; one settled again is rewritten.
        const endedFile = h.path.join(folder, "2026-11-10T09-00-00Z-ended.md");
        yield* h.write(endedFile, `${yield* h.read(endedFile)}\nthe Star's note\n`);
        due.shell = { ...due.shell, settledAt: at("2026-11-10T13:01:30.000Z") };
        yield* h.runPass;
        assert.match(yield* h.read(endedFile), /the Star's note/);
        assert.match(yield* h.read(dueFile), /^ended: "2026-11-10T13:01:30.000Z"$/m);
        assert.deepStrictEqual(h.threads.settles, [due.shell.id]);

        const [view] = (yield* h.stars.view).stars;
        assert.deepStrictEqual(view?.channels, [
          { slug: "main", threadId: held.shell.id, sleeps: { heldBy: "run" } },
        ]);
        // `main`'s newest conversation is the open one, so it reads as asleep since the Star's creation;
        // the page draws an awake Star from its open conversation.
        assert.strictEqual(view?.asleepSince, star.created);
        assert.deepStrictEqual(view?.conversations, names);
        assert.deepStrictEqual((yield* h.stars.transcript(star, names[0]!))?.threadId, "ended");
        assert.strictEqual(yield* h.stars.transcript(star, "../../../etc/passwd"), undefined);
        // Once its newest has ended too, asleep since that conversation's end.
        held.shell = {
          ...held.shell,
          settledOverride: "settled",
          settledAt: at("2026-11-10T13:02:00.000Z"),
        };
        assert.strictEqual((yield* h.stars.view).stars[0]?.asleepSince, "2026-11-10T13:02:00.000Z");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "hands a use the current conversation of its channel and the newest, once it has looked",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
        const h = yield* harness;
        const star = yield* h.oldStar(h.stars);
        h.threads.add(star.projectId, "older", {
          createdAt: at("2026-11-10T08:00:00.000Z"),
          settledOverride: "settled",
          settledAt: at("2026-11-10T09:00:00.000Z"),
        });
        h.threads.add(star.projectId, "due", {
          createdAt: at("2026-11-10T11:00:00.000Z"),
          promptCacheExpiresAt: at("2026-11-10T12:00:00.000Z"),
        });
        const open = h.threads.add(star.projectId, "open", {
          createdAt: at("2026-11-10T12:50:00.000Z"),
          promptCacheExpiresAt: at("2026-11-10T13:20:00.000Z"),
        });
        h.threads.add(star.projectId, "fork", {
          createdAt: at("2026-11-10T12:55:00.000Z"),
          lineage: {
            parentThreadId: open.shell.id,
            relationshipToParent: "fork",
            rootThreadId: open.shell.id,
          },
        });

        const seen = (to: Channel) =>
          h.stars.withConversation(star, to, ({ current, newest }) =>
            Effect.succeed([String(current?.id ?? null), String(newest?.id ?? null)]),
          );
        assert.deepStrictEqual(yield* seen("main"), ["open", "open"]);
        assert.deepStrictEqual(h.threads.settles, [ThreadId.make("due")]);
        // No work conversation yet: a wake would take the Star's newest in any channel.
        assert.deepStrictEqual(yield* seen("work"), ["null", "open"]);
        // One that ended; main's conversation settled since is not of its channel.
        h.threads.add(star.projectId, "work-ended", {
          createdAt: at("2026-11-10T10:00:00.000Z"),
          settledOverride: "settled",
          settledAt: at("2026-11-10T10:30:00.000Z"),
          tags: [channelTag("work")],
        });
        assert.deepStrictEqual(yield* seen("work"), ["null", "work-ended"]);
        const work = h.threads.add(star.projectId, "work-open", {
          createdAt: at("2026-11-10T12:58:00.000Z"),
          promptCacheExpiresAt: at("2026-11-10T13:20:00.000Z"),
          tags: [channelTag("work")],
        });
        assert.deepStrictEqual(yield* seen("work"), ["work-open", "work-open"]);
        assert.deepStrictEqual(yield* seen("main"), ["open", "open"]);

        assert.deepStrictEqual(yield* h.stars.ofThread(open.shell.id), { star, channel: "main" });
        assert.deepStrictEqual(yield* h.stars.ofThread(work.shell.id), { star, channel: "work" });
        assert.strictEqual(yield* h.stars.ofThread(ThreadId.make("fork")), undefined);

        // The view serves each open channel's current conversation, by slug; `asleepSince` is the default channel's.
        const [view] = (yield* h.stars.view).stars;
        assert.deepStrictEqual(
          view?.channels.map((each) => [each.slug, each.threadId]),
          [
            ["main", open.shell.id],
            ["work", work.shell.id],
          ],
        );
        assert.deepStrictEqual(servedChannel(view, "work")?.sleeps, {
          at: "2026-11-10T13:20:00.000Z",
        });
        assert.strictEqual(view?.asleepSince, "2026-11-10T13:00:00.000Z");
      }).pipe(Effect.scoped),
  );
  it.effect(
    "serves the model a wake into the default channel takes: its settings' choice, else its newest conversation's, else any channel's",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
        const h = yield* harness;
        const star = yield* h.oldStar(h.stars);
        const model = (name: string) => ({
          instanceId: ProviderInstanceId.make("codex"),
          model: name,
        });
        const served = Effect.map(h.stars.view, (view) => view.stars[0]?.model);
        assert.strictEqual(yield* served, null);
        // Before the Star's first conversation, the default channel's settings choose, as its first wake takes them.
        h.limits.providers = [
          {
            instanceId: ProviderInstanceId.make("codex"),
            driver: "codex" as ProviderDriverKind,
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-11-10T12:00:00.000Z",
            models: [{ slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null }],
            slashCommands: [],
            skills: [],
          } satisfies ServerProvider,
        ];
        const settings = h.path.join(star.root, ".pult/channels/main/settings.yaml");
        const created = yield* h.read(settings);
        yield* h.write(settings, `${created}provider: codex\nmodel: gpt-6.2-sol\n`);
        assert.deepInclude(yield* served, model("gpt-6.2-sol"));
        yield* h.write(settings, created);
        assert.strictEqual(yield* served, null);
        h.threads.add(star.projectId, "work", {
          createdAt: at("2026-11-10T12:30:00.000Z"),
          settledOverride: "settled",
          settledAt: at("2026-11-10T12:40:00.000Z"),
          tags: [channelTag("work")],
          modelSelection: model("work-model"),
        });
        assert.deepStrictEqual(yield* served, model("work-model"));
        h.threads.add(star.projectId, "older", {
          createdAt: at("2026-11-10T08:00:00.000Z"),
          settledOverride: "settled",
          settledAt: at("2026-11-10T09:00:00.000Z"),
          modelSelection: model("older-model"),
        });
        h.threads.add(star.projectId, "newer", {
          createdAt: at("2026-11-10T10:00:00.000Z"),
          settledOverride: "settled",
          settledAt: at("2026-11-10T11:00:00.000Z"),
          modelSelection: model("newer-model"),
        });
        assert.deepStrictEqual(yield* served, model("newer-model"));
      }).pipe(Effect.scoped),
  );
  it.effect(
    "leaves alone a root thread with no channel tag, or one a link paired below full access started",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
        const h = yield* harness;
        const star = yield* h.oldStar(h.stars);
        h.threads.add(star.projectId, "ended", {
          createdAt: at("2026-11-10T08:00:00.000Z"),
          settledOverride: "settled",
          settledAt: at("2026-11-10T09:00:00.000Z"),
        });
        // A full-access link is not fenced: its thread is the Star's conversation.
        const open = h.threads.add(star.projectId, "open", {
          createdAt: at("2026-11-10T12:00:00.000Z"),
          promptCacheExpiresAt: at("2026-11-10T13:20:00.000Z"),
          linkOrigin: { sessionId: "link-full", label: "Desk", access: "full-access" },
        });
        // Newer than either, one due and one settled since; an origin stamped before access was recorded stays fenced.
        const fenced = h.threads.add(
          star.projectId,
          "fenced",
          {
            createdAt: at("2026-11-10T12:30:00.000Z"),
            promptCacheExpiresAt: at("2026-11-10T12:40:00.000Z"),
            linkOrigin: { sessionId: "link-1", label: "Laptop", access: "auto" },
          },
          [run("fenced-run", "completed")],
        );
        const fencedEnded = h.threads.add(star.projectId, "fenced-ended", {
          createdAt: at("2026-11-10T10:00:00.000Z"),
          settledOverride: "settled",
          settledAt: at("2026-11-10T11:00:00.000Z"),
          linkOrigin: { sessionId: "link-2", label: "Phone" },
        });
        // Untagged, one due and one settled: no conversation of the Star's, whatever a client started it.
        const untagged = h.threads.add(
          star.projectId,
          "untagged",
          {
            createdAt: at("2026-11-10T12:45:00.000Z"),
            promptCacheExpiresAt: at("2026-11-10T12:50:00.000Z"),
            tags: [],
          },
          [run("untagged-run", "completed")],
        );
        h.threads.add(star.projectId, "untagged-ended", {
          createdAt: at("2026-11-10T10:30:00.000Z"),
          settledOverride: "settled",
          settledAt: at("2026-11-10T11:30:00.000Z"),
          tags: ["pult:child:star:x"],
        });

        yield* h.runPass;
        assert.deepStrictEqual(h.threads.settles, []);
        assert.deepStrictEqual(
          yield* h.fs.readDirectory(
            h.path.join(star.root, ".pult/channels/main/conversations/env-1"),
          ),
          ["2026-11-10T08-00-00Z-ended.md"],
        );
        // The fenced and untagged threads are newer, yet neither current nor the newest a wake would take.
        const seen = yield* h.stars.withConversation(star, "work", ({ current, newest }) =>
          Effect.succeed([String(current?.id ?? null), String(newest?.id)]),
        );
        assert.deepStrictEqual(seen, ["null", open.shell.id]);
        assert.strictEqual((yield* h.stars.ofThread(open.shell.id))?.star.id, star.id);
        assert.strictEqual(yield* h.stars.ofThread(fenced.shell.id), undefined);
        assert.strictEqual(yield* h.stars.ofThread(fencedEnded.shell.id), undefined);
        assert.strictEqual(yield* h.stars.ofThread(untagged.shell.id), undefined);
        assert.deepStrictEqual(
          (yield* h.stars.view).stars[0]?.channels.map((each) => each.threadId),
          [open.shell.id],
        );
      }).pipe(Effect.scoped),
  );
});

describe("a full context", () => {
  const later = at("2026-11-10T13:30:00.000Z");
  /** A provider turn that ended with the run `run` fakes, reporting this usage. */
  const turnUsing = (usedTokens: number, maxTokens?: number) =>
    ({
      id: "turn-full",
      providerThreadId: "provider-thread",
      completedAt: at("2026-11-10T12:01:00.000Z"),
      tokenUsage: { usedTokens, maxTokens, updatedAt: "2026-11-10T12:01:00.000Z" },
    }) as unknown as OrchestrationV2ProviderTurn;
  const conversation = (
    h: Effect.Success<typeof harness>,
    star: Stars.Star,
    id: string,
    tags: ReadonlyArray<string>,
    runs: OrchestrationV2Run[],
    usage: OrchestrationV2ProviderTurn,
  ) => {
    const thread = h.threads.add(
      star.projectId,
      id,
      { createdAt: at("2026-11-10T11:50:00.000Z"), promptCacheExpiresAt: later, tags: [...tags] },
      runs,
    );
    thread.providerTurns = [usage];
    return thread;
  };

  it.effect(
    "ends an idle conversation once its context reaches its channel's rotate-on-context, before its cache expires, and the next message finds none",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
        const h = yield* harness;
        const star = yield* h.oldStar(h.stars);
        // Every channel at 120k, which `work` reached; `unit-2` at its own, the default 250k reached.
        yield* h.write(
          h.path.join(star.root, ".pult/channels/settings.yaml"),
          "rotate-on-context: 120k\n",
        );
        yield* h.write(
          h.path.join(star.root, ".pult/channels/unit-2/settings.yaml"),
          "rotate-on-context: 250k\n",
        );
        const work = conversation(
          h,
          star,
          "work",
          [channelTag("work")],
          [run("work-run", "completed")],
          turnUsing(150_000, 200_000),
        );
        const unit = conversation(
          h,
          star,
          "unit",
          [channelTag("unit-2")],
          [run("unit-run", "completed")],
          turnUsing(250_000, 1_000_000),
        );

        // `main`, which Create Star set `never`, keeps its cache's deadline however full.
        const main = conversation(
          h,
          star,
          "main",
          [channelTag("main")],
          [run("main-run", "completed")],
          turnUsing(900_000, 1_000_000),
        );

        // Due now, as the route serves it: the end of its last turn.
        assert.deepStrictEqual((yield* h.stars.view).stars[0]?.channels, [
          { slug: "main", threadId: main.shell.id, sleeps: { at: "2026-11-10T13:30:00.000Z" } },
          { slug: "unit-2", threadId: unit.shell.id, sleeps: { at: "2026-11-10T12:01:00.000Z" } },
          { slug: "work", threadId: work.shell.id, sleeps: { at: "2026-11-10T12:01:00.000Z" } },
        ]);
        const current = yield* h.stars.withConversation(star, "unit-2", ({ current }) =>
          Effect.succeed(current),
        );
        assert.strictEqual(current, null);
        assert.sameMembers(h.threads.settles, [work.shell.id, unit.shell.id]);
        assert.deepStrictEqual(
          yield* h.fs.readDirectory(
            h.path.join(star.root, ".pult/channels/work/conversations/env-1"),
          ),
          ["2026-11-10T11-50-00Z-work.md"],
        );
        assert.deepStrictEqual(
          yield* h.fs.readDirectory(
            h.path.join(star.root, ".pult/channels/unit-2/conversations/env-1"),
          ),
          ["2026-11-10T11-50-00Z-unit.md"],
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "holds a conversation stopped by a usage limit past its expiry and full context, until settled by hand",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
        const h = yield* harness;
        const star = yield* h.oldStar(h.stars);
        // No reset known for either: the hold does not wait on one.
        const limited = { status: "failed", lastErrorClass: "usage_limit" } as const;
        const work = conversation(
          h,
          star,
          "work",
          [channelTag("work")],
          [run("work-run", "failed")],
          turnUsing(250_000, 1_000_000),
        );
        work.shell = { ...work.shell, ...limited };
        const user = h.threads.add(
          star.projectId,
          "main",
          { ...limited, promptCacheExpiresAt: at("2026-11-10T12:00:00.000Z") },
          [run("user-run", "failed")],
        );

        yield* h.runPass;
        assert.deepStrictEqual(h.threads.settles, []);
        assert.deepStrictEqual((yield* h.stars.view).stars[0]?.channels, [
          { slug: "main", threadId: user.shell.id, sleeps: { heldBy: "usage-limit" } },
          { slug: "work", threadId: work.shell.id, sleeps: { heldBy: "usage-limit" } },
        ]);
        assert.deepStrictEqual(yield* h.stars.sleepByHand(star), {
          slept: false,
          heldBy: "usage-limit",
        });
        assert.deepStrictEqual(h.threads.settles, []);

        user.shell = {
          ...user.shell,
          settledOverride: "settled",
          settledAt: at("2026-11-10T13:00:00.000Z"),
        };
        assert.deepStrictEqual(
          (yield* h.stars.view).stars[0]?.channels.map((channel) => channel.slug),
          ["work"],
        );
      }).pipe(Effect.scoped),
  );

  it.effect("waits for a run on or queued, and ends it on the look after the queue drains", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
      const h = yield* harness;
      const star = yield* h.oldStar(h.stars);
      const work = conversation(
        h,
        star,
        "work",
        [channelTag("work")],
        [run("work-run", "running"), { ...run("work-next", "queued"), ordinal: 2 }],
        turnUsing(250_000, 1_000_000),
      );

      yield* h.runPass;
      assert.deepStrictEqual(h.threads.settles, []);
      assert.deepStrictEqual(servedChannel((yield* h.stars.view).stars[0], "work")?.sleeps, {
        heldBy: "run",
      });
      work.runs = [run("work-run", "completed"), { ...run("work-next", "queued"), ordinal: 2 }];
      yield* h.runPass;
      assert.deepStrictEqual(h.threads.settles, []);
      assert.deepStrictEqual(servedChannel((yield* h.stars.view).stars[0], "work")?.sleeps, {
        heldBy: "queued",
      });

      work.runs = [run("work-run", "completed"), { ...run("work-next", "completed"), ordinal: 2 }];
      yield* h.runPass;
      assert.deepStrictEqual(h.threads.settles, [work.shell.id]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "waits for background work its turn ended awaiting, against its own request too, and not for a dev server",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
        const h = yield* harness;
        const star = yield* h.oldStar(h.stars);
        const work = conversation(
          h,
          star,
          "work",
          [channelTag("work")],
          [run("work-run", "completed")],
          turnUsing(250_000, 1_000_000),
        );
        const devServer = { taskId: "dev", kind: "command" } as const;
        work.shell = {
          ...work.shell,
          pendingBackgroundTasks: [
            devServer,
            { taskId: "compare", kind: "command", awaited: true },
          ],
        };

        yield* h.runPass;
        yield* h.stars.sleepNow(star, {
          threadId: work.shell.id,
          runId: RunId.make("work-run"),
          calledAt: at("2026-11-10T12:00:30.000Z"),
        });
        assert.deepStrictEqual(h.threads.settles, []);
        assert.deepStrictEqual(servedChannel((yield* h.stars.view).stars[0], "work")?.sleeps, {
          heldBy: "background-work",
        });

        // The awaited command ended; the dev server runs on.
        work.shell = { ...work.shell, pendingBackgroundTasks: [devServer] };
        yield* h.runPass;
        assert.deepStrictEqual(h.threads.settles, [work.shell.id]);
      }).pipe(Effect.scoped),
  );
});

describe("a Star's request to sleep", () => {
  const later = at("2026-11-10T13:30:00.000Z");
  /** A request made at 12:00:30, half way through the turn `run` fakes. */
  const asked = (threadId: ThreadId, runId: string): Stars.StarSleepRequest => ({
    threadId,
    runId: RunId.make(runId),
    calledAt: at("2026-11-10T12:00:30.000Z"),
  });

  it.effect(
    "settles the conversation before its deadline and writes the transcript in one look",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
        const h = yield* harness;
        const star = yield* h.oldStar(h.stars);
        const asks = h.threads.add(
          star.projectId,
          "asks",
          { createdAt: at("2026-11-10T12:50:00.000Z"), promptCacheExpiresAt: later },
          [run("asks-run", "completed")],
        );
        const other = h.threads.add(
          star.projectId,
          "other",
          { createdAt: at("2026-11-10T12:40:00.000Z"), promptCacheExpiresAt: later },
          [run("other-run", "completed")],
        );

        yield* h.stars.sleepNow(star, asked(asks.shell.id, "asks-run"));
        assert.deepStrictEqual(h.threads.settles, [asks.shell.id]);
        assert.strictEqual(other.shell.settledOverride, null);
        assert.match(
          yield* h.read(
            h.path.join(
              star.root,
              ".pult/channels/main/conversations/env-1/2026-11-10T12-50-00Z-asks.md",
            ),
          ),
          /^ended: "2026-11-10T13:00:00.000Z"$/m,
        );
      }).pipe(Effect.scoped),
  );

  it.effect("leaves it awake where a run followed the turn or a thread below works", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
      const h = yield* harness;
      const star = yield* h.oldStar(h.stars);
      const conversation = (id: string, runs: ReadonlyArray<OrchestrationV2Run>) =>
        h.threads.add(star.projectId, id, { promptCacheExpiresAt: later }, [...runs]);
      const turn = (id: string) => ({ ...run(id, "completed"), ordinal: 1 });
      // A user's message queued behind the turn; a notification that already ran after it.
      const queued = conversation("queued", [
        turn("queued-1"),
        { ...run("queued-2", "queued"), ordinal: 2 },
      ]);
      const followed = conversation("followed", [
        turn("followed-1"),
        { ...run("followed-2", "completed"), ordinal: 2 },
      ]);
      const delegating = conversation("delegating", [turn("delegating-1")]);
      delegating.subagents = [{ status: "running" } as OrchestrationV2Subagent];

      for (const [thread, runId] of [
        [queued, "queued-1"],
        [followed, "followed-1"],
        [delegating, "delegating-1"],
      ] as const)
        yield* h.stars.sleepNow(star, asked(thread.shell.id, runId));
      assert.deepStrictEqual(h.threads.settles, []);

      delegating.subagents = [{ status: "completed" } as OrchestrationV2Subagent];
      yield* h.stars.sleepNow(star, asked(delegating.shell.id, "delegating-1"));
      assert.deepStrictEqual(h.threads.settles, [delegating.shell.id]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves it awake where a message was steered into the turn after the call", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
      const h = yield* harness;
      const star = yield* h.oldStar(h.stars);
      const conversation = (id: string, steeredAt: string) => {
        const thread = h.threads.add(star.projectId, id, { promptCacheExpiresAt: later }, [
          run(`${id}-run`, "completed"),
        ]);
        // The turn's own message, then one steered into it.
        thread.messages = [
          userMessage(`${id}-first`, `${id}-run`, "2026-11-10T12:00:00.000Z"),
          userMessage(`${id}-steered`, `${id}-run`, steeredAt),
        ];
        return thread;
      };
      const after = conversation("after", "2026-11-10T12:00:40.000Z");
      const before = conversation("before", "2026-11-10T12:00:20.000Z");

      yield* h.stars.sleepNow(star, asked(after.shell.id, "after-run"));
      assert.deepStrictEqual(h.threads.settles, []);
      yield* h.stars.sleepNow(star, asked(before.shell.id, "before-run"));
      assert.deepStrictEqual(h.threads.settles, [before.shell.id]);
    }).pipe(Effect.scoped),
  );
});

describe("the user's request to sleep", () => {
  const later = at("2026-11-10T13:30:00.000Z");

  it.effect("settles an awake, unheld conversation before its deadline", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
      const h = yield* harness;
      const star = yield* h.oldStar(h.stars);
      const current = h.threads.add(
        star.projectId,
        "current",
        { createdAt: at("2026-11-10T12:50:00.000Z"), promptCacheExpiresAt: later },
        [run("current-run", "completed")],
      );

      assert.deepStrictEqual(yield* h.stars.sleepByHand(star), { slept: true });
      assert.deepStrictEqual(h.threads.settles, [current.shell.id]);
      assert.match(
        yield* h.read(
          h.path.join(
            star.root,
            ".pult/channels/main/conversations/env-1/2026-11-10T12-50-00Z-current.md",
          ),
        ),
        /^ended: "2026-11-10T13:00:00.000Z"$/m,
      );
      assert.deepStrictEqual(yield* h.stars.sleepByHand(star), { slept: false, asleep: true });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "ends the named channel's conversation alone, the default channel's where none is named",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
        const h = yield* harness;
        const star = yield* h.oldStar(h.stars);
        const work = h.threads.add(
          star.projectId,
          "work",
          {
            createdAt: at("2026-11-10T12:55:00.000Z"),
            promptCacheExpiresAt: later,
            tags: [channelTag("work")],
          },
          [run("work-run", "completed")],
        );
        assert.deepStrictEqual(yield* h.stars.sleepByHand(star), { slept: false, asleep: true });
        const user = h.threads.add(
          star.projectId,
          "main",
          { createdAt: at("2026-11-10T12:50:00.000Z"), promptCacheExpiresAt: later },
          [run("user-run", "completed")],
        );
        assert.deepStrictEqual(yield* h.stars.sleepByHand(star), { slept: true });
        assert.deepStrictEqual(h.threads.settles, [user.shell.id]);
        assert.strictEqual(work.shell.settledOverride, null);
        assert.deepStrictEqual(yield* h.stars.sleepByHand(star, "work"), { slept: true });
        assert.deepStrictEqual(h.threads.settles, [user.shell.id, work.shell.id]);
      }).pipe(Effect.scoped),
  );

  it.effect("refuses naming the hold where something holds the conversation awake", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T13:00:00.000Z"));
      const h = yield* harness;
      const star = yield* h.oldStar(h.stars);
      const current = h.threads.add(star.projectId, "current", { promptCacheExpiresAt: later }, [
        run("current-run", "completed"),
      ]);
      current.subagents = [{ status: "running" } as OrchestrationV2Subagent];

      assert.deepStrictEqual(yield* h.stars.sleepByHand(star), {
        slept: false,
        heldBy: "subagent",
      });
      assert.deepStrictEqual(h.threads.settles, []);
    }).pipe(Effect.scoped),
  );
});

describe("tellRetiredAsks", () => {
  it.effect(
    "tells each Star with a file left in .pult/asks to post it again, naming no channel",
    () =>
      Effect.gen(function* () {
        const h = yield* harness;
        const asking = yield* h.oldStar(h.stars);
        const quiet = yield* h.oldStar(h.stars);
        yield* h.write(h.path.join(asking.root, ".pult/asks/crate.md"), "# Which crate?\n");
        yield* h.write(h.path.join(quiet.root, ".pult/asks/notes.txt"), "no ask");
        const told: Array<Delivery> = [];
        yield* tellRetiredAsks(h.stars, (delivery) =>
          Effect.sync(() => {
            told.push(delivery);
            return { outcome: "launched" as const, threadId: null };
          }),
        ).pipe(Effect.provide(NodeServices.layer));
        assert.deepStrictEqual(
          told.map(({ star, text, to, key, sender }) => ({ star: star.id, text, to, key, sender })),
          [
            {
              star: asking.id,
              text: RETIRED_ASKS_NOTICE,
              to: undefined,
              key: "asks-retired",
              sender: "plugin",
            },
          ],
        );
      }).pipe(Effect.scoped),
  );
});
