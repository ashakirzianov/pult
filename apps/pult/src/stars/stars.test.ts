// Run with `node --test src/stars/stars.test.ts`.
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import type { RouteStar, StarsAnswer } from "./plugin.ts";
import {
  cardRows,
  channelOf,
  creationTarget,
  drawnHome,
  type EnvironmentReading,
  findStarOfThread,
  isEarlierConversation,
  isStaleThread,
  newTranscripts,
  starsOf,
  starsSignature,
  wakeHome,
  workingChannels,
} from "./stars.ts";

const CREATED = "2026-11-01T00:00:00.000Z";

const routeStar = (id: string, overrides: Partial<RouteStar> = {}): RouteStar => ({
  id,
  name: "",
  description: "",
  tint: "amber",
  created: CREATED,
  root: `/Users/a/.pult/stars/${id}`,
  projectId: "star-project",
  instructions: `/Users/a/.pult/stars/${id}/instructions.md`,
  defaultChannel: "main",
  channels: [],
  asleepSince: CREATED,
  model: null,
  conversations: [],
  schedules: [],
  ...overrides,
});
const answer = (stars: ReadonlyArray<RouteStar>, hidden: ReadonlyArray<string> = []) =>
  ({ directory: "/Users/a/.pult/stars", hidden, stars }) satisfies StarsAnswer;
const thread = (
  environmentId: string,
  id: string,
  createdAt: string,
  overrides: Partial<{
    projectId: string;
    parentId: string | null;
    settled: boolean;
    settledAt: string | null;
    working: boolean;
    rootId: string;
    tags: ReadonlyArray<string>;
    sideChat: boolean;
  }> = {},
) => ({
  environmentId,
  id,
  rootId: id,
  projectId: "star-project",
  parentId: null,
  settled: false,
  settledAt: null,
  createdAt,
  working: false,
  workingSince: null,
  ageFrom: createdAt,
  tags: [] as ReadonlyArray<string>,
  sideChat: false,
  ...overrides,
});
/** A conversation of a Star's in `slug`, as the plugin names one: a root thread of its project tagged with its channel. */
const conversation = (id: string, slug: string, overrides: Parameters<typeof thread>[3] = {}) =>
  thread("a", id, CREATED, { tags: [`pult:channel:${slug}`], ...overrides });
const open = (slug: string, threadId: string) => ({
  slug,
  threadId,
  sleeps: { at: "2026-11-05T00:00:00.000Z" },
});

NodeTest.describe("starsOf", () => {
  NodeTest.test(
    "merges one id on several environments into one Star with a home on each, named by its first",
    () => {
      const stars = starsOf(
        [
          {
            environmentId: "a",
            answer: answer([routeStar("one", { name: "Vega" })]),
            origins: new Map([["one", "git@x:s"]]),
          },
          {
            environmentId: "b",
            answer: answer([routeStar("one", { name: "Other", projectId: "p" }), routeStar("two")]),
            origins: new Map([["two", "git@x:two"]]),
          },
        ],
        [],
      );
      NodeAssert.deepEqual(
        stars.map((star) => [star.id, star.name]),
        [
          ["one", "Vega"],
          ["two", ""],
        ],
      );
      NodeAssert.deepEqual(
        stars[0]?.homes.map((home) => [home.environmentId, home.projectId, home.origin]),
        [
          ["a", "star-project", "git@x:s"],
          ["b", "p", undefined],
        ],
      );
      // Each Star's home its own repository's origin.
      NodeAssert.deepEqual(
        stars[1]?.homes.map((home) => home.origin),
        ["git@x:two"],
      );
    },
  );

  NodeTest.test(
    "takes the live row of the conversation a home's plugin names as the default channel's current",
    () => {
      const threads = [
        thread("a", "older", "2026-11-01T00:00:00.000Z"),
        thread("b", "newer", "2026-11-02T00:00:00.000Z", { working: true }),
        thread("b", "unnamed", "2026-11-03T00:00:00.000Z"),
      ];
      const [star] = starsOf(
        [
          {
            environmentId: "a",
            answer: answer([routeStar("one", { channels: [open("main", "older")] })]),
          },
          {
            environmentId: "b",
            answer: answer([routeStar("one", { channels: [open("main", "newer")] })]),
          },
        ],
        threads,
      );
      NodeAssert.equal(star?.current?.id, "newer");
      NodeAssert.deepEqual(
        star?.channels.map(({ slug, thread }) => [slug, thread.id]),
        [["main", "newer"]],
      );
    },
  );

  const of = (channels: RouteStar["channels"], threads: ReturnType<typeof thread>[]) =>
    starsOf([{ environmentId: "a", answer: answer([routeStar("one", { channels })]) }], threads)[0];

  NodeTest.test(
    "holds every open channel by slug, the default channel's alone the current conversation",
    () => {
      const star = of(
        [open("main", "m"), open("review-x", "r"), open("user", "u")],
        [conversation("m", "main"), conversation("r", "review-x"), conversation("u", "user")],
      );
      NodeAssert.deepEqual(
        star?.channels.map(({ slug, thread }) => [slug, thread.id]),
        [
          ["main", "m"],
          ["review-x", "r"],
          ["user", "u"],
        ],
      );
      NodeAssert.equal(star?.current?.id, "m");
      // The record names the default channel: `user` is then the one, and `main` an ordinary one.
      const named = starsOf(
        [
          {
            environmentId: "a",
            answer: answer([
              routeStar("one", {
                defaultChannel: "user",
                channels: [open("main", "m"), open("user", "u")],
              }),
            ]),
          },
        ],
        [conversation("m", "main"), conversation("u", "user")],
      )[0];
      NodeAssert.equal(named?.defaultChannel, "user");
      NodeAssert.equal(named?.current?.id, "u");
    },
  );

  NodeTest.test("holds another channel open while the default channel sleeps", () => {
    const userAsleep = of([open("work", "w")], [conversation("w", "work")]);
    NodeAssert.deepEqual(
      userAsleep?.channels.map(({ slug }) => slug),
      ["work"],
    );
    NodeAssert.equal(userAsleep?.current, null);
  });

  NodeTest.test(
    "is asleep only while no channel is open: none named, or each seen settled or held by no row",
    () => {
      const asleep = (channels: RouteStar["channels"], threads: ReturnType<typeof thread>[]) =>
        of(channels, threads)?.channels.length === 0 ? "asleep" : "awake";
      NodeAssert.equal(asleep([], [thread("a", "t", CREATED)]), "asleep");
      NodeAssert.equal(
        asleep(
          [open("main", "u"), open("work", "w")],
          [
            conversation("u", "main", { settled: true }),
            conversation("w", "work", { settled: true }),
          ],
        ),
        "asleep",
      );
      NodeAssert.equal(asleep([open("work", "w")], []), "asleep");
      NodeAssert.equal(
        asleep(
          [open("main", "u"), open("work", "w")],
          [conversation("u", "main", { settled: true }), conversation("w", "work")],
        ),
        "awake",
      );
    },
  );

  NodeTest.test("has slept since the latest of its homes' sleeps", () => {
    const [star] = starsOf(
      [
        {
          environmentId: "a",
          answer: answer([routeStar("one", { asleepSince: "2026-11-03T09:00:00.000Z" })]),
        },
        {
          environmentId: "b",
          answer: answer([routeStar("one", { asleepSince: "2026-11-02T09:00:00.000Z" })]),
        },
      ],
      [],
    );
    NodeAssert.equal(star?.asleepSince, "2026-11-03T09:00:00.000Z");
  });
});

NodeTest.describe("starsSignature", () => {
  NodeTest.test(
    "changes when a home's channel settles while another home's newer thread of the slug stays open",
    () => {
      const answers = [
        {
          environmentId: "laptop",
          answer: answer([routeStar("one", { channels: [open("work", "older")] })]),
        },
        {
          environmentId: "desk",
          answer: answer([routeStar("one", { channels: [open("work", "newer")] })]),
        },
      ];
      const newer = thread("desk", "newer", "2026-11-02T00:00:00.000Z");
      const [both] = starsOf(answers, [thread("laptop", "older", CREATED), newer]);
      const [settled] = starsOf(answers, [
        thread("laptop", "older", CREATED, { settled: true }),
        newer,
      ]);
      NodeAssert.ok(both !== undefined && settled !== undefined);
      NodeAssert.deepEqual(both.awakeOn, ["laptop", "desk"]);
      NodeAssert.deepEqual(settled.awakeOn, ["desk"]);
      // The Star looks the same, the desk's conversation its channel's either way: only `awakeOn` tells the sleep.
      NodeAssert.deepEqual(
        settled.channels.map(({ thread }) => thread.id),
        both.channels.map(({ thread }) => thread.id),
      );
      NodeAssert.notDeepEqual(starsSignature([settled]), starsSignature([both]));
    },
  );
});

NodeTest.describe("cardRows", () => {
  const child = (id: string, createdAt: string, tags: ReadonlyArray<string>, settled = false) =>
    thread("a", id, createdAt, {
      projectId: "repo",
      tags: ["pult:child:star:one", ...tags],
      settled,
    });
  const starWith = (channels: ReturnType<typeof open>[], threads: ReturnType<typeof thread>[]) => {
    const [star] = starsOf(
      [{ environmentId: "a", answer: answer([routeStar("one", { channels })]) }],
      threads,
    );
    if (star === undefined) throw new Error("No Star.");
    return star;
  };
  const shape = (rows: ReturnType<typeof cardRows<ReturnType<typeof thread>>>) => ({
    channels: rows.channels.map(({ slug, thread, children }) => [
      slug,
      thread?.id ?? null,
      children.map(({ id }) => id),
    ]),
  });

  NodeTest.test(
    "lists each child under its channel's row, the default channel's with none, the default channel's row first, oldest first, and no side chat of one",
    () => {
      const threads = [
        conversation("u", "main"),
        conversation("w", "work"),
        conversation("b", "build"),
        thread("a", "archived", CREATED, { tags: ["pult:channel:archived"], settled: true }),
        child("late", "2026-11-03T00:00:00.000Z", ["pult:channel:build"]),
        child("early", "2026-11-02T00:00:00.000Z", ["pult:channel:build"]),
        child("untagged", "2026-11-02T00:00:00.000Z", []),
        child("with-main", "2026-11-02T00:00:00.000Z", ["pult:channel:main"]),
        // `user` is an ordinary channel's name, its row sleeping with its child.
        child("with-user", "2026-11-02T00:00:00.000Z", ["pult:channel:user"]),
        // A side chat of a child carries its tags, and is no child of its own.
        thread("a", "aside", CREATED, {
          projectId: "repo",
          parentId: "early",
          tags: ["pult:child:star:one", "pult:channel:build"],
          sideChat: true,
        }),
        // Another Star's child, and a thread of no Star's.
        thread("a", "other", CREATED, { projectId: "repo", tags: ["pult:child:star:two"] }),
        thread("a", "plain", CREATED, { projectId: "repo" }),
      ];
      const star = starWith([open("main", "u"), open("work", "w"), open("build", "b")], threads);
      NodeAssert.deepEqual(shape(cardRows(star, threads)), {
        channels: [
          ["main", "u", ["untagged", "with-main"]],
          ["build", "b", ["early", "late"]],
          ["user", null, ["with-user"]],
          ["work", "w", []],
        ],
      });
    },
  );

  NodeTest.test(
    "keeps a sleeping channel's row, reading Asleep, while a child is unsettled, and loses it after",
    () => {
      const unsettled = [
        conversation("u", "main"),
        child("builder", CREATED, ["pult:channel:review"]),
      ];
      const asleep = starWith([open("main", "u")], unsettled);
      NodeAssert.deepEqual(shape(cardRows(asleep, unsettled)), {
        channels: [
          ["main", "u", []],
          ["review", null, ["builder"]],
        ],
      });
      const settled = [
        conversation("u", "main"),
        child("builder", CREATED, ["pult:channel:review"], true),
      ];
      NodeAssert.deepEqual(shape(cardRows(starWith([open("main", "u")], settled), settled)), {
        channels: [["main", "u", []]],
      });
    },
  );

  NodeTest.test(
    "lists no settled child, and keeps a channel row its conversation alone holds",
    () => {
      const threads = [
        conversation("w", "work"),
        child("done", CREATED, ["pult:channel:work"], true),
        child("done-main", CREATED, ["pult:channel:main"], true),
      ];
      NodeAssert.deepEqual(shape(cardRows(starWith([open("work", "w")], threads), threads)), {
        channels: [
          ["main", null, []],
          ["work", "w", []],
        ],
      });
    },
  );

  NodeTest.test(
    "reads a conversation the page has seen settle as asleep, and lists no conversation as a child",
    () => {
      const threads = [
        conversation("w", "work", { settled: true }),
        // A thread the Star launched into its own project is a conversation, not a child.
        thread("a", "own", CREATED, { tags: ["pult:child:star:one", "pult:channel:work"] }),
        child("builder", CREATED, ["pult:channel:work"]),
      ];
      const star = starWith([open("work", "w")], [conversation("w", "work")]);
      NodeAssert.deepEqual(shape(cardRows(star, threads)), {
        channels: [
          ["main", null, []],
          ["work", null, ["builder"]],
        ],
      });
    },
  );

  NodeTest.test(
    "counts a channel as working by its conversation, a thread below it, or an unsettled child or a thread below one",
    () => {
      const threads = [
        conversation("u", "main"),
        conversation("i", "idle"),
        conversation("w", "busy", { working: true }),
        conversation("s", "spawning"),
        thread("a", "s-sub", CREATED, { rootId: "s", working: true }),
        // A sleeping channel whose child works.
        { ...child("builder", CREATED, ["pult:channel:review"]), working: true },
        // A child with no channel tag belongs to the default channel; a thread below it works.
        child("untagged", CREATED, []),
        thread("a", "untagged-sub", CREATED, { rootId: "untagged", working: true }),
        // A settled child's work counts for nothing.
        { ...child("done", CREATED, ["pult:channel:idle"], true), working: true },
      ];
      const star = starWith(
        [open("main", "u"), open("idle", "i"), open("busy", "w"), open("spawning", "s")],
        threads,
      );
      NodeAssert.deepEqual([...workingChannels(cardRows(star, threads), threads)].toSorted(), [
        "busy",
        "main",
        "review",
        "spawning",
      ]);
      const idle = threads.map((each) => ({ ...each, working: false }));
      NodeAssert.equal(workingChannels(cardRows(star, idle), idle).size, 0);
    },
  );
});

NodeTest.describe("isStaleThread", () => {
  NodeTest.test(
    "a thread inactive for more than a day is stale; one working, waiting, awaiting the user or stopped by a usage limit is not",
    () => {
      const now = Date.parse("2026-11-03T00:00:00.000Z");
      const idle = {
        ageFrom: "2026-11-01T23:59:00.000Z",
        updatedAt: "2026-11-02T12:00:00.000Z",
        awaitsUser: false,
        pendingCard: null,
        usageLimit: null,
      };
      NodeAssert.equal(isStaleThread(idle, null, now), true);
      // Its last activity is the age its row shows, `ageFrom`, else `updatedAt`.
      NodeAssert.equal(
        isStaleThread({ ...idle, ageFrom: "2026-11-02T00:01:00.000Z" }, null, now),
        false,
      );
      NodeAssert.equal(isStaleThread({ ...idle, ageFrom: null }, null, now), false);
      NodeAssert.equal(isStaleThread(idle, "working", now), false);
      NodeAssert.equal(isStaleThread(idle, "waiting", now), false);
      NodeAssert.equal(isStaleThread({ ...idle, awaitsUser: true }, null, now), false);
      NodeAssert.equal(
        isStaleThread({ ...idle, pendingCard: { id: "card", since: idle.ageFrom } }, null, now),
        false,
      );
      NodeAssert.equal(
        isStaleThread({ ...idle, usageLimit: { resetsAt: null } }, null, now),
        false,
      );
    },
  );
});

NodeTest.describe("channelOf", () => {
  NodeTest.test("reads the first valid channel tag, none where there is none", () => {
    NodeAssert.equal(channelOf({ tags: [] }), undefined);
    NodeAssert.equal(channelOf({ tags: ["pult:child:star:s1"] }), undefined);
    NodeAssert.equal(channelOf({ tags: ["pult:channel:work"] }), "work");
    NodeAssert.equal(
      channelOf({ tags: ["pult:channel:Not A Slug", "pult:channel:review-2", "pult:channel:x"] }),
      "review-2",
    );
  });
});

NodeTest.describe("a Star's places", () => {
  const [star] = starsOf(
    [
      {
        environmentId: "a",
        answer: answer([
          routeStar("one", { asleepSince: "2026-11-02T00:00:00.000Z", conversations: ["x.md"] }),
        ]),
      },
      {
        environmentId: "b",
        answer: answer([
          routeStar("one", {
            asleepSince: "2026-11-03T00:00:00.000Z",
            conversations: ["y.md", "z.md"],
          }),
        ]),
      },
    ],
    [],
  );

  NodeTest.test(
    "is drawn from its current conversation's home, else the one that slept last",
    () => {
      NodeAssert.equal(star && drawnHome(star)?.environmentId, "b");
      NodeAssert.deepEqual(star && drawnHome(star)?.conversations, ["y.md", "z.md"]);
      const awake = star && { ...star, current: thread("a", "t", CREATED) };
      NodeAssert.equal(awake && drawnHome(awake)?.environmentId, "a");
    },
  );

  NodeTest.test("wakes in the home it is drawn from, else its first held one", () => {
    NodeAssert.equal(star && wakeHome(star, () => true)?.environmentId, "b");
    NodeAssert.equal(
      star && wakeHome(star, (environmentId) => environmentId === "a")?.environmentId,
      "a",
    );
    NodeAssert.equal(star && wakeHome(star, () => false), undefined);
  });

  NodeTest.test(
    "has earlier conversations in its default channel only on the home it is drawn from, settled roots of its project",
    () => {
      const earlier = (overrides: Parameters<typeof thread>[3], environmentId = "b") =>
        star !== undefined &&
        isEarlierConversation(
          star,
          thread(environmentId, "t", CREATED, {
            settled: true,
            tags: ["pult:channel:main"],
            ...overrides,
          }),
        );
      NodeAssert.equal(earlier({}), true);
      NodeAssert.equal(earlier({}, "a"), false);
      NodeAssert.equal(earlier({ settled: false }), false);
      NodeAssert.equal(earlier({ parentId: "t0" }), false);
      NodeAssert.equal(earlier({ projectId: "other" }), false);
      NodeAssert.equal(earlier({ tags: ["pult:channel:work"] }), false);
      NodeAssert.equal(earlier({ tags: ["pult:channel:user"] }), false);
      // An untagged root thread is no conversation of the Star's.
      NodeAssert.equal(earlier({ tags: [] }), false);
    },
  );

  NodeTest.test("owns the root threads of its homes' projects, not their subagents", () => {
    NodeAssert.equal(
      findStarOfThread(star ? [star] : [], {
        environmentId: "b",
        projectId: "star-project",
        parentId: null,
      })?.id,
      "one",
    );
    NodeAssert.equal(
      findStarOfThread(star ? [star] : [], {
        environmentId: "b",
        projectId: "star-project",
        parentId: "last",
      }),
      undefined,
    );
  });
});

NodeTest.describe("newTranscripts", () => {
  NodeTest.test("names the transcripts a Star's answer gained since the earlier one", () => {
    const earlier = answer([routeStar("one", { conversations: ["a.md"] }), routeStar("two")]);
    const next = answer([
      routeStar("one", { conversations: ["a.md", "b.md", "c.md"] }),
      routeStar("two"),
      routeStar("three", { conversations: ["d.md"] }),
    ]);
    NodeAssert.deepEqual(newTranscripts(earlier, next), [
      { starId: "one", names: ["b.md", "c.md"] },
    ]);
  });

  NodeTest.test("names none on the first answer, which the sync on connect commits", () => {
    NodeAssert.deepEqual(
      newTranscripts(undefined, answer([routeStar("one", { conversations: ["a.md"] })])),
      [],
    );
  });
});

NodeTest.describe("creationTarget", () => {
  const reading = (
    id: string,
    overrides: Partial<EnvironmentReading> = {},
  ): EnvironmentReading => ({
    id,
    phase: "ready",
    loaded: true,
    read: "read",
    attempted: false,
    ...overrides,
  });

  const decide = (
    environments: EnvironmentReading[],
    overrides: Partial<{
      enabled: boolean;
      restoring: boolean;
      halted: boolean;
      stars: number;
    }> = {},
  ) =>
    creationTarget({
      enabled: true,
      restoring: false,
      halted: false,
      stars: 0,
      environments,
      ...overrides,
    });

  NodeTest.test("creates on the first ready environment once every one has answered", () => {
    NodeAssert.equal(
      decide([reading("a", { phase: "offline", read: "failed" }), reading("b"), reading("c")]),
      "b",
    );
    NodeAssert.equal(decide([reading("a", { read: "none" }), reading("b")]), "b");
    NodeAssert.equal(decide([reading("a", { attempted: true }), reading("b")]), "b");
  });

  NodeTest.test(
    "waits while an environment is still connecting, reading or loading its projects, or the page restores",
    () => {
      NodeAssert.equal(
        decide([reading("a"), reading("b", { phase: "connecting", read: "pending" })]),
        undefined,
      );
      NodeAssert.equal(decide([reading("a"), reading("b", { read: "pending" })]), undefined);
      NodeAssert.equal(decide([reading("a"), reading("b", { loaded: false })]), undefined);
      NodeAssert.equal(decide([reading("a")], { restoring: true }), undefined);
    },
  );

  NodeTest.test(
    "creates nothing while a Star is held, Show Star is off, every environment was tried, or none has the plugin",
    () => {
      NodeAssert.equal(decide([reading("a")], { stars: 1 }), undefined);
      NodeAssert.equal(decide([reading("a", { read: "none" })]), undefined);
      NodeAssert.equal(decide([reading("a")], { enabled: false }), undefined);
      NodeAssert.equal(decide([reading("a", { attempted: true })]), undefined);
    },
  );

  NodeTest.test(
    "creates nothing while a ready environment's Stars failed to read, since it may hold the Star",
    () => {
      NodeAssert.equal(decide([reading("a", { read: "failed" }), reading("b")]), undefined);
      NodeAssert.equal(decide([reading("a"), reading("b", { read: "failed" })]), undefined);
    },
  );

  NodeTest.test("creates nothing on another environment after a creation failed", () => {
    NodeAssert.equal(
      decide([reading("a", { attempted: true }), reading("b")], { halted: true }),
      undefined,
    );
  });
});
