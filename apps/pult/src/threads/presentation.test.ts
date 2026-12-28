// Run with `node --test src/threads/presentation.test.ts`.
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import {
  v2Project,
  v2ShellSnapshot,
  v2ThreadShell,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import { applyShellStreamEvents } from "../../../../packages/client-runtime/src/state/shellReducer.ts";
import {
  limitedLabel,
  nextWake,
  NO_THREAD_FEATURES,
  onlyCursorMoved,
  promptCacheWarning,
  shellThreads,
  shelve,
  threadPresenter,
  threadStatus,
} from "./presentation.ts";
import { isSubagent, sideChatsOf } from "./store.ts";

const NOW = "2026-06-20T12:00:00.000Z";
const ALL = { settlement: true, snooze: true, pinning: true };
const at = (iso: string) => DateTime.makeUnsafe(iso);

function thread(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
  environmentId = "env",
) {
  return presentThreadShell(EnvironmentId.make(environmentId), {
    ...v2ThreadShell,
    id: ThreadId.make(id),
    ...overrides,
  });
}

const ids = (threads: ReadonlyArray<{ readonly id: string }>) => threads.map((each) => each.id);

const subagentOf = (root: string) => ({
  lineage: {
    rootThreadId: ThreadId.make(root),
    parentThreadId: ThreadId.make(root),
    relationshipToParent: "subagent" as const,
  },
});

const sideChatOf = (parent: string) => ({
  lineage: {
    rootThreadId: ThreadId.make(parent),
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: "fork" as const,
    sideChat: true,
  },
});

const NO_HIDDEN: ReadonlySet<string> = new Set();

NodeTest.describe("shelve", () => {
  NodeTest.test(
    "puts a thread on one shelf: snoozed, then settled, then pinned, then active",
    () => {
      const shelves = shelve(
        [
          thread("snoozed-settled-pinned", {
            snoozedUntil: at("2026-06-20T15:00:00.000Z"),
            settledOverride: "settled",
            pinnedAt: at("2026-06-19T00:00:00.000Z"),
          }),
          thread("settled-pinned", {
            settledOverride: "settled",
            pinnedAt: at("2026-06-19T00:00:00.000Z"),
          }),
          thread("pinned", { pinnedAt: at("2026-06-19T00:00:00.000Z") }),
          thread("woken", { snoozedUntil: at("2026-06-20T11:00:00.000Z") }),
        ],
        NOW,
        () => ALL,
      );
      NodeAssert.deepEqual(ids(shelves.snoozed), ["snoozed-settled-pinned"]);
      NodeAssert.deepEqual(ids(shelves.settled), ["settled-pinned"]);
      NodeAssert.deepEqual(ids(shelves.pinned), ["pinned"]);
      NodeAssert.deepEqual(ids(shelves.active), ["woken"]);
    },
  );

  NodeTest.test("keeps every thread off the shelves a server does not advertise", () => {
    const shelves = shelve(
      [
        thread("snoozed", { snoozedUntil: at("2026-06-20T15:00:00.000Z") }),
        thread("settled", { settledOverride: "settled" }),
      ],
      NOW,
      () => NO_THREAD_FEATURES,
    );
    NodeAssert.deepEqual(ids(shelves.active).toSorted(), ["settled", "snoozed"]);
    NodeAssert.deepEqual([...shelves.snoozed, ...shelves.settled], []);
  });

  NodeTest.test("leaves out archived, deleted, subagent and side chat threads", () => {
    const shelves = shelve(
      [
        thread("archived", { archivedAt: at(NOW) }),
        thread("deleted", { deletedAt: at(NOW) }),
        thread("subagent", subagentOf("root")),
        thread("side-chat", sideChatOf("root")),
      ],
      NOW,
      () => ALL,
    );
    NodeAssert.deepEqual(
      [shelves.pinned, shelves.active, shelves.snoozed, shelves.settled].flat(),
      [],
    );
  });

  NodeTest.test("orders pins by their arranged keys and snoozes by the soonest wake", () => {
    const pinnedAt = at("2026-06-19T00:00:00.000Z");
    const shelves = shelve(
      [
        thread("pin-b", { pinnedAt, pinOrderKey: "b" }),
        thread("pin-a", { pinnedAt, pinOrderKey: "a" }),
        thread("wakes-later", { snoozedUntil: at("2026-06-21T09:00:00.000Z") }),
        thread("wakes-sooner", { snoozedUntil: at("2026-06-20T13:00:00.000Z") }),
      ],
      NOW,
      () => ALL,
    );
    NodeAssert.deepEqual(ids(shelves.pinned), ["pin-a", "pin-b"]);
    NodeAssert.deepEqual(ids(shelves.snoozed), ["wakes-sooner", "wakes-later"]);
    NodeAssert.equal(
      nextWake(shelves.snoozed, Date.parse(NOW)),
      Date.parse("2026-06-20T13:00:00.000Z"),
    );
  });
});

NodeTest.describe("threadStatus", () => {
  const request = (kind: "command" | "user_input") => ({
    id: RuntimeRequestId.make("request"),
    kind,
    createdAt: at(NOW),
  });
  const running = (status: OrchestrationV2ThreadShell["status"]) => ({
    latestRunId: RunId.make("run"),
    activeRunId: RunId.make("run"),
    status,
  });
  const completed = {
    latestRunId: RunId.make("run"),
    status: "completed" as const,
    latestRunCompletedAt: at("2026-06-20T11:00:00.000Z"),
  };
  const status = (overrides: Partial<OrchestrationV2ThreadShell>) =>
    threadStatus(thread("t", overrides), NOW);

  NodeTest.test("badges what waits on the user W, ahead of a running agent", () => {
    NodeAssert.deepEqual(
      status({ ...running("running"), pendingRuntimeRequest: request("command") }),
      {
        label: "Approval",
        badge: "W",
      },
    );
    NodeAssert.deepEqual(status({ pendingRuntimeRequest: request("user_input") }), {
      label: "Input",
      badge: "W",
    });
  });

  NodeTest.test("badges an agent at work R, queued or running, and a failed one F", () => {
    NodeAssert.deepEqual(status(running("running")), { label: "Working", badge: "R" });
    NodeAssert.deepEqual(status(running("queued")), { label: "Working", badge: "R" });
    NodeAssert.deepEqual(status(running("failed")), { label: "Failed", badge: "F" });
    NodeAssert.deepEqual(status({ ...running("failed"), lastErrorClass: "usage_limit" }), {
      label: "Limited",
      badge: "F",
    });
  });

  NodeTest.test("shows Plan Ready only once the plan's run has settled", () => {
    const plan = { interactionMode: "plan" as const, hasActionableProposedPlan: true };
    NodeAssert.deepEqual(status({ ...plan, ...completed, lastVisitedAt: at(NOW) }), {
      label: "Plan Ready",
      badge: "W",
    });
    NodeAssert.equal(status({ ...plan, ...running("running") })?.label, "Working");
    // Completed, but still the runtime's active run: not settled yet.
    NodeAssert.equal(
      status({ ...plan, ...completed, activeRunId: RunId.make("run"), lastVisitedAt: at(NOW) }),
      null,
    );
  });

  NodeTest.test("shows a snooze that ended Woke until the thread is visited or settled", () => {
    const woken = {
      snoozedAt: at("2026-06-20T09:00:00.000Z"),
      snoozedUntil: at("2026-06-20T11:30:00.000Z"),
    };
    NodeAssert.deepEqual(status({ ...woken, lastVisitedAt: at("2026-06-20T10:00:00.000Z") }), {
      label: "Woke",
      badge: "W",
    });
    NodeAssert.equal(status({ ...woken, lastVisitedAt: at("2026-06-20T11:45:00.000Z") }), null);
    NodeAssert.equal(status({ ...woken, settledOverride: "settled" }), null);
    NodeAssert.equal(status({ ...woken, snoozedUntil: at("2026-06-20T13:00:00.000Z") }), null);
  });

  NodeTest.test(
    "labels an unseen completion Done without a badge, and a seen one not at all",
    () => {
      NodeAssert.deepEqual(
        status({ ...completed, lastVisitedAt: at("2026-06-20T10:00:00.000Z") }),
        {
          label: "Done",
          badge: null,
        },
      );
      NodeAssert.equal(
        status({ ...completed, lastVisitedAt: at("2026-06-20T11:30:00.000Z") }),
        null,
      );
    },
  );
});

NodeTest.describe("shellThreads", () => {
  NodeTest.test(
    "lists the shelves in order, then the subagents and side chats on none, and drops archived threads",
    () => {
      const threads = shellThreads(
        [
          {
            environmentId: "env",
            threads: [
              thread("side-chat", sideChatOf("active")),
              // A plain fork is a thread of its own, with a card.
              thread("fork", {
                lineage: {
                  rootThreadId: ThreadId.make("active"),
                  parentThreadId: ThreadId.make("active"),
                  relationshipToParent: "fork",
                },
              }),
              thread("subagent", subagentOf("active")),
              thread("settled", { settledOverride: "settled" }),
              thread("archived", { archivedAt: at(NOW) }),
              thread("active"),
              thread("snoozed", { snoozedUntil: at("2026-06-20T15:00:00.000Z") }),
              thread("pinned", { pinnedAt: at("2026-06-19T00:00:00.000Z") }),
            ],
            projects: [],
            features: ALL,
            hidden: NO_HIDDEN,
          },
        ],
        NOW,
      );
      NodeAssert.deepEqual(
        threads.map((each) => [each.id, each.shelf]),
        [
          ["pinned", "pinned"],
          ["active", "active"],
          ["fork", "active"],
          ["snoozed", "snoozed"],
          ["settled", "settled"],
          ["subagent", null],
          ["side-chat", null],
        ],
      );
      const [subagent, sideChat] = threads.slice(-2);
      NodeAssert.equal(subagent?.parentId, "active");
      NodeAssert.equal(subagent?.rootId, "active");
      NodeAssert.equal(subagent !== undefined && isSubagent(subagent), true);
      NodeAssert.equal(sideChat?.parentId, "active");
      NodeAssert.equal(sideChat?.sideChat, true);
      NodeAssert.equal(sideChat !== undefined && isSubagent(sideChat), false);
    },
  );

  NodeTest.test(
    "lists a thread's unsettled side chats, newest first, for its Side chats shelf",
    () => {
      const threads = shellThreads(
        [
          {
            environmentId: "env",
            threads: [
              thread("parent"),
              thread("other"),
              thread("older", {
                ...sideChatOf("parent"),
                createdAt: at("2026-06-20T09:00:00.000Z"),
              }),
              thread("newer", {
                ...sideChatOf("parent"),
                createdAt: at("2026-06-20T10:00:00.000Z"),
              }),
              thread("settled", { ...sideChatOf("parent"), settledOverride: "settled" }),
              thread("elsewhere", sideChatOf("other")),
              thread("subagent", subagentOf("parent")),
            ],
            projects: [],
            features: ALL,
            hidden: NO_HIDDEN,
          },
        ],
        NOW,
      );
      NodeAssert.deepEqual(ids(sideChatsOf(threads, { environmentId: "env", id: "parent" })), [
        "newer",
        "older",
      ]);
    },
  );

  NodeTest.test("counts upstream's Waiting as in motion", () => {
    const [waiting] = shellThreads(
      [
        {
          environmentId: "env",
          threads: [thread("t", { latestRunId: RunId.make("run"), status: "idle" })],
          projects: [],
          features: ALL,
          hidden: NO_HIDDEN,
        },
      ],
      NOW,
    );
    NodeAssert.equal(waiting?.waiting, true);
    NodeAssert.equal(waiting?.working, true);
  });

  NodeTest.test(
    "dates a card by its latest run's end, else the user's latest message, a settled one by its settlement",
    () => {
      const message = {
        latestUserMessageAt: at("2026-06-20T08:00:00.000Z"),
        updatedAt: at("2026-06-20T11:00:00.000Z"),
      };
      const threads = shellThreads(
        [
          {
            environmentId: "env",
            threads: [
              thread("ran", {
                ...message,
                latestRunId: RunId.make("run"),
                status: "completed",
                latestRunCompletedAt: at("2026-06-20T08:30:00.000Z"),
              }),
              thread("active", message),
              thread("settled", {
                ...message,
                settledOverride: "settled",
                settledAt: at("2026-06-20T09:00:00.000Z"),
              }),
            ],
            projects: [],
            features: ALL,
            hidden: NO_HIDDEN,
          },
        ],
        NOW,
      );
      NodeAssert.deepEqual(
        threads.map((each) => [each.id, each.ageFrom]),
        [
          ["ran", "2026-06-20T08:30:00.000Z"],
          ["active", "2026-06-20T08:00:00.000Z"],
          ["settled", "2026-06-20T09:00:00.000Z"],
        ],
      );
    },
  );

  NodeTest.test("carries the server's prompt cache expiry, absent from an older server", () => {
    const threads = shellThreads(
      [
        {
          environmentId: "env",
          threads: [
            thread("known", { promptCacheExpiresAt: at("2026-06-20T12:07:00.000Z") }),
            thread("unknown", { promptCacheExpiresAt: null }),
            thread("older"),
          ],
          projects: [],
          features: ALL,
          hidden: NO_HIDDEN,
        },
      ],
      NOW,
    );
    NodeAssert.deepEqual(
      new Map(threads.map((each) => [each.id, each.promptCacheExpiresAt])),
      new Map([
        ["known", "2026-06-20T12:07:00.000Z"],
        ["unknown", null],
        ["older", undefined],
      ]),
    );
  });

  NodeTest.test("carries a usage limit's stop and its reset until the run resumes", () => {
    const failed = { latestRunId: RunId.make("run"), status: "failed" as const };
    const threads = shellThreads(
      [
        {
          environmentId: "env",
          threads: [
            thread("resets", {
              ...failed,
              lastErrorClass: "usage_limit",
              usageLimitResetAt: "2026-06-20T14:00:00.000Z",
            }),
            thread("unknown", { ...failed, lastErrorClass: "usage_limit" }),
            thread("failed", failed),
            thread("resumed", {
              latestRunId: RunId.make("run"),
              activeRunId: RunId.make("run"),
              status: "running",
              lastErrorClass: "usage_limit",
            }),
          ],
          projects: [],
          features: ALL,
          hidden: NO_HIDDEN,
        },
      ],
      NOW,
    );
    const label = (id: string) => {
      const usageLimit = threads.find((each) => each.id === id)?.usageLimit ?? null;
      return usageLimit === null ? null : limitedLabel(usageLimit, Date.parse(NOW), "UTC");
    };
    NodeAssert.deepEqual(["resets", "unknown", "failed", "resumed"].map(label), [
      "Limited · resets 14:00",
      "Limited",
      null,
      null,
    ]);
    NodeAssert.equal(
      limitedLabel({ resetsAt: "2026-06-21T09:00:00.000Z" }, Date.parse(NOW), "UTC"),
      "Limited · resets tomorrow 09:00",
    );
  });

  NodeTest.test("puts a Star's threads on no shelf, dated by their settlement once asleep", () => {
    const star = {
      ...v2Project,
      id: ProjectId.make("star"),
      // Hidden by the plugin's list, wherever its folder is.
      workspaceRoot: "/Users/a/star",
    };
    const asleep = {
      projectId: star.id,
      settledOverride: "settled" as const,
      settledAt: at("2026-06-20T09:00:00.000Z"),
    };
    const threads = shellThreads(
      [
        {
          environmentId: "env",
          threads: [
            thread("awake", { projectId: star.id }),
            thread("asleep", asleep),
            thread("other", { projectId: v2Project.id }),
          ],
          projects: [v2Project, star],
          features: ALL,
          hidden: new Set([star.id]),
        },
      ],
      NOW,
    );
    NodeAssert.deepEqual(
      threads.map((each) => [each.id, each.shelf, each.settled]),
      [
        ["other", "active", false],
        ["awake", null, false],
        ["asleep", null, true],
      ],
    );
    NodeAssert.equal(threads.at(-1)?.ageFrom, "2026-06-20T09:00:00.000Z");
  });

  NodeTest.test(
    "keeps a thread a Star launched off the active and working shelves, and on the others as any thread",
    () => {
      const launched = { tags: ["review", "pult:child:star:abc"] };
      const threads = shellThreads(
        [
          {
            environmentId: "env",
            threads: [
              thread("active", launched),
              thread("pinned", { ...launched, pinnedAt: at("2026-06-19T00:00:00.000Z") }),
              thread("working", {
                ...launched,
                latestRunId: RunId.make("run"),
                activeRunId: RunId.make("run"),
                status: "running",
              }),
              thread("snoozed", { ...launched, snoozedUntil: at("2026-06-20T15:00:00.000Z") }),
              thread("settled", { ...launched, settledOverride: "settled" }),
              thread("other", { tags: ["pult:work"] }),
            ],
            projects: [],
            features: ALL,
            hidden: NO_HIDDEN,
          },
        ],
        NOW,
      );
      NodeAssert.deepEqual(
        threads.map((each) => [each.id, each.shelf]),
        [
          ["pinned", "pinned"],
          ["other", "active"],
          ["snoozed", "snoozed"],
          ["settled", "settled"],
          ["active", null],
          ["working", null],
        ],
      );
      NodeAssert.deepEqual(
        threads.filter((each) => each.offInbox).map((each) => each.id),
        ["active", "working"],
      );
    },
  );

  NodeTest.test(
    "merges the environments' shelves, each thread shelved by its own server's features",
    () => {
      const settled = { settledOverride: "settled" as const };
      const threads = shellThreads(
        [
          {
            environmentId: "env",
            threads: [thread("same", settled)],
            projects: [],
            features: ALL,
            hidden: NO_HIDDEN,
          },
          {
            environmentId: "other",
            threads: [thread("same", settled, "other")],
            projects: [],
            features: NO_THREAD_FEATURES,
            hidden: NO_HIDDEN,
          },
        ],
        NOW,
      );
      NodeAssert.deepEqual(
        threads.map((each) => [each.environmentId, each.id, each.shelf]),
        [
          ["other", "same", "active"],
          ["env", "same", "settled"],
        ],
      );
    },
  );
});

NodeTest.describe("a shell batch", () => {
  const delta = (sequence: number, row: OrchestrationV2ThreadShell) => ({
    kind: "thread.updated" as const,
    sequence,
    location: "active" as const,
    thread: row,
  });

  NodeTest.test(
    "that changes no row moves the cursor alone, and its rows keep their presented threads",
    () => {
      const present = threadPresenter(EnvironmentId.make("env"));
      const before = { ...v2ShellSnapshot, snapshotSequence: 4 };
      const presented = before.threads.map(present);
      const after = applyShellStreamEvents(before, [
        delta(5, { ...v2ThreadShell }),
        delta(6, v2ThreadShell),
      ]);
      NodeAssert.equal(after.snapshotSequence, 6);
      NodeAssert.equal(onlyCursorMoved(before, after), true);
      NodeAssert.equal(after.threads.map(present)[0], presented[0]);
    },
  );

  NodeTest.test("that changes a row presents that row alone anew", () => {
    const present = threadPresenter(EnvironmentId.make("env"));
    const other = { ...v2ThreadShell, id: ThreadId.make("other") };
    const before = { ...v2ShellSnapshot, threads: [v2ThreadShell, other], snapshotSequence: 4 };
    const presented = before.threads.map(present);
    const after = applyShellStreamEvents(before, [delta(5, { ...other, title: "Renamed" })]);
    NodeAssert.equal(onlyCursorMoved(before, after), false);
    const next = after.threads.map(present);
    NodeAssert.equal(next[0], presented[0]);
    NodeAssert.notEqual(next[1], presented[1]);
    NodeAssert.equal(next[1]?.title, "Renamed");
    // A field the snapshot gains or loses is a change too.
    const cut = { before: NOW, asOfSequence: 4, counts: [] };
    NodeAssert.equal(onlyCursorMoved(before, { ...before, olderSettled: cut } as never), false);
  });
});

NodeTest.describe("promptCacheWarning", () => {
  const now = Date.parse(NOW);
  const expiring = (iso: string | null | undefined) =>
    promptCacheWarning({ promptCacheExpiresAt: iso }, now);

  NodeTest.test("warns from 10 minutes before the cache expires until it does", () => {
    NodeAssert.equal(expiring("2026-06-20T12:10:30.000Z"), null);
    NodeAssert.equal(expiring("2026-06-20T12:10:00.000Z"), "Prompt cache expires in 10m");
    NodeAssert.equal(expiring("2026-06-20T12:06:20.000Z"), "Prompt cache expires in 7m");
    NodeAssert.equal(expiring("2026-06-20T12:00:20.000Z"), "Prompt cache expires in 1m");
    NodeAssert.equal(expiring(NOW), null);
    NodeAssert.equal(expiring("2026-06-20T11:50:00.000Z"), null);
  });

  NodeTest.test("says nothing where the server knows no expiry", () => {
    NodeAssert.equal(expiring(null), null);
    NodeAssert.equal(expiring(undefined), null);
  });
});
