// Run with `node --test src/panel/order.test.ts`.
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import type { ShelfName } from "../threads/store.ts";
import {
  addSourceControl,
  closedShelves,
  closeIn,
  DEFAULT_SHELF_ORDER,
  dockStatusShelves,
  draftCards,
  explorerEntries,
  jumpTargets,
  maximizeIn,
  moveIn,
  openIn,
  openShelves,
  PANEL_SHELVES,
  type PanelRows,
  parseShelfOrder,
} from "./order.ts";

const file = (environmentId: string, path: string) => ({
  scheme: "pult",
  authority: environmentId,
  path,
  toString: () => `pult://${environmentId}${path}`,
});
const thread = (id: string, shelf: ShelfName | null, environmentId = "env") => ({
  environmentId,
  id,
  shelf,
});
const draft = (projectId: string, environmentId = "env") => ({
  environmentId,
  projectId,
  preview: "Fix it",
  createdAt: "2026-11-02T00:00:00.000Z",
});

function panel(
  overrides: Partial<PanelRows<ReturnType<typeof file>, ReturnType<typeof thread>>> = {},
) {
  return {
    stars: [],
    environmentIds: ["env"],
    files: [],
    drafts: [],
    secrets: [],
    extensions: [],
    threads: [],
    selection: undefined,
    open: PANEL_SHELVES,
    settledCount: 10,
    ...overrides,
  };
}

const keys = (targets: ReadonlyArray<{ readonly key: string }>) =>
  targets.map((target) => target.key);

NodeTest.describe("jumpTargets", () => {
  NodeTest.test(
    "reaches the Explorer's files, then the drafts and the secrets, then shelf by shelf the extensions' rows and the threads, as the panel lists them, a row on two shelves where it comes first",
    () => {
      const targets = jumpTargets(
        panel({
          environmentIds: ["env", "other"],
          files: [file("other", "/b.ts"), file("env", "/a.ts")],
          drafts: [draft("project")],
          secrets: [{ environmentId: "other", threadId: "asker", id: "card" }],
          extensions: [
            ...(["inbox", "working", "snoozed", "settled"] as const).map((shelf) => ({
              environmentId: "env",
              extension: "x",
              key: shelf,
              shelf,
              inbox: false,
            })),
            { environmentId: "env", extension: "x", key: "read", shelf: "channels", inbox: false },
            { environmentId: "env", extension: "x", key: "unread", shelf: "channels", inbox: true },
          ],
          threads: [
            thread("settled", "settled"),
            thread("pinned", "pinned"),
            thread("snoozed", "snoozed"),
            thread("active", "active"),
            thread("working", "working"),
            thread("subagent", null),
          ],
        }),
      );
      NodeAssert.deepEqual(keys(targets), [
        "pult://env/a.ts",
        "pult://other/b.ts",
        "draft:env/project",
        "secret:other/asker/card",
        'extension:["env","x","inbox"]',
        'extension:["env","x","unread"]',
        "env/pinned",
        "env/active",
        'extension:["env","x","read"]',
        'extension:["env","x","working"]',
        "env/working",
        'extension:["env","x","snoozed"]',
        "env/snoozed",
        'extension:["env","x","settled"]',
        "env/settled",
      ]);
    },
  );

  NodeTest.test("reaches the shelves' rows in the open shelves' order", () => {
    const targets = jumpTargets(
      panel({
        stars: ["one"],
        files: [file("env", "/a.ts")],
        threads: [thread("active", "active"), thread("working", "working")],
        open: ["explorer", "stars", "working", "limits"],
      }),
    );
    NodeAssert.deepEqual(keys(targets), ["pult://env/a.ts", "star:one", "env/working"]);
  });

  NodeTest.test("reaches no row of a closed shelf, not even the selected one", () => {
    const threads = [
      thread("active", "active"),
      thread("working", "working"),
      thread("snoozed", "snoozed"),
      thread("old", "settled"),
    ];
    const files = [file("env", "/a.ts")];
    NodeAssert.deepEqual(
      keys(
        jumpTargets(
          panel({
            stars: ["one"],
            files,
            extensions: [
              { environmentId: "env", extension: "x", key: "row", shelf: "snoozed", inbox: false },
            ],
            threads,
            open: [],
            selection: "env/active",
          }),
        ),
      ),
      [],
    );
    NodeAssert.deepEqual(
      keys(
        jumpTargets(
          panel({
            stars: ["one"],
            files,
            threads,
            open: ["explorer", "inbox", "snoozed", "limits"],
            selection: "env/working",
          }),
        ),
      ),
      ["pult://env/a.ts", "env/active", "env/snoozed"],
    );
  });

  NodeTest.test("reaches the settled tail's shown threads, and the selected one beyond it", () => {
    const threads = ["a", "b", "c", "d"].map((id) => thread(id, "settled"));
    NodeAssert.deepEqual(keys(jumpTargets(panel({ threads, settledCount: 2 }))), [
      "env/a",
      "env/b",
    ]);
    NodeAssert.deepEqual(
      keys(jumpTargets(panel({ threads, settledCount: 2, selection: "env/d" }))),
      ["env/a", "env/b", "env/d"],
    );
  });

  NodeTest.test("reaches the Explorer's files alone while no environment is held", () => {
    const targets = jumpTargets(
      panel({
        environmentIds: [],
        files: [file("gone", "/a.ts")],
        threads: [thread("one", "active")],
      }),
    );
    NodeAssert.deepEqual(keys(targets), ["pult://gone/a.ts"]);
  });
});

NodeTest.describe("shelf order", () => {
  NodeTest.test("keeps a shelf's place when closed and reopened, including after restart", () => {
    const docked = moveIn(openIn(DEFAULT_SHELF_ORDER, "sourceControl"), "working", "bottom");
    const closed = closeIn(closeIn(docked, "working"), "explorer");
    const restored = parseShelfOrder(JSON.parse(JSON.stringify(closed)), PANEL_SHELVES);
    NodeAssert.ok(restored);
    NodeAssert.deepEqual(closedShelves(restored), ["explorer", "working"]);
    const reopened = openIn(openIn(restored, "working"), "explorer");
    NodeAssert.deepEqual(openShelves(reopened, "top"), docked.top);
    NodeAssert.deepEqual(openShelves(reopened, "bottom"), docked.bottom);
  });

  NodeTest.test("moves a shelf within and across groups, including while closed", () => {
    const order = {
      top: ["stars", "inbox", "explorer"],
      bottom: ["working", "settled"],
      closed: ["explorer", "working"],
      maximized: null,
    };
    NodeAssert.deepEqual(moveIn(order, "stars", "bottom", "working", true), {
      top: ["inbox", "explorer"],
      bottom: ["working", "stars", "settled"],
      closed: order.closed,
      maximized: null,
    });
    NodeAssert.deepEqual(closedShelves(moveIn(order, "working", "top", "explorer")), [
      "working",
      "explorer",
    ]);
    NodeAssert.equal(moveIn(order, "stars", "top", "inbox"), order);
  });

  NodeTest.test(
    "docks Working, Snoozed and Limits at the bottom, by default and once in a saved order, which gains Channels after Inbox",
    () => {
      NodeAssert.deepEqual(DEFAULT_SHELF_ORDER, {
        top: ["stars", "explorer", "sourceControl", "inbox", "channels", "settled"],
        bottom: ["working", "snoozed", "limits"],
        closed: ["sourceControl"],
        maximized: null,
      });
      const saved = {
        top: ["limits", "inbox", "stars", "working", "settled"],
        bottom: ["explorer", "snoozed"],
        closed: ["limits", "stars"],
        maximized: null,
      } as const;
      const docked = dockStatusShelves(saved);
      NodeAssert.deepEqual(docked, {
        top: ["inbox", "stars", "settled"],
        bottom: ["explorer", "snoozed", "working", "limits"],
        closed: saved.closed,
        maximized: null,
      });
      const restored = parseShelfOrder(JSON.parse(JSON.stringify(docked)), PANEL_SHELVES);
      NodeAssert.ok(restored);
      const raised = moveIn(restored, "working", "top", "inbox");
      NodeAssert.deepEqual(
        parseShelfOrder(JSON.parse(JSON.stringify(raised)), PANEL_SHELVES)?.top,
        ["working", "inbox", "channels", "stars", "sourceControl", "settled"],
      );
    },
  );

  NodeTest.test(
    "gives an order kept before Source Control the shelf closed at its default place, after Files",
    () => {
      // The left panel's order as v4 kept it.
      const v4 = {
        top: ["stars", "explorer", "inbox", "channels", "settled"],
        bottom: ["working", "snoozed", "limits"],
        closed: ["limits"],
        maximized: "inbox",
      };
      const parsed = parseShelfOrder(v4, PANEL_SHELVES);
      NodeAssert.ok(parsed);
      NodeAssert.deepEqual(addSourceControl(parsed), {
        top: ["stars", "explorer", "sourceControl", "inbox", "channels", "settled"],
        bottom: ["working", "snoozed", "limits"],
        closed: ["limits", "sourceControl"],
        maximized: "inbox",
      });
    },
  );

  NodeTest.test("migrates the previous open and tray orders and adds new shelves", () => {
    NodeAssert.deepEqual(
      parseShelfOrder({ open: ["channels"], closed: ["schedules", "asks"] }, [
        "asks",
        "channels",
        "schedules",
        "settings",
      ]),
      {
        top: ["channels", "schedules", "settings", "asks"],
        bottom: [],
        closed: ["schedules", "asks"],
        maximized: null,
      },
    );
    // The right panel's order as 0.0.32 saved it, a Star's shelves alone, takes a thread's at their default places.
    NodeAssert.deepEqual(
      parseShelfOrder(
        {
          top: ["channel", "asks", "channels"],
          bottom: ["schedules", "settings"],
          closed: ["asks"],
        },
        [
          "asks",
          "channels",
          "channel",
          "thread",
          "changes",
          "actions",
          "servers",
          "subagents",
          "schedules",
          "settings",
        ],
      ),
      {
        top: [
          "channel",
          "thread",
          "changes",
          "actions",
          "servers",
          "subagents",
          "asks",
          "channels",
        ],
        bottom: ["schedules", "settings"],
        closed: ["asks"],
        maximized: null,
      },
    );
    // A shelf before them stuck to the bottom leaves them in the top group, their default one.
    NodeAssert.deepEqual(
      parseShelfOrder({ top: ["asks", "channels"], bottom: ["channel", "settings"], closed: [] }, [
        "asks",
        "channels",
        "channel",
        "thread",
        "changes",
        "settings",
      ]),
      {
        top: ["asks", "channels", "thread", "changes"],
        bottom: ["channel", "settings"],
        closed: [],
        maximized: null,
      },
    );
    NodeAssert.equal(
      parseShelfOrder({ top: ["stars"], bottom: ["stars"], closed: [] }, PANEL_SHELVES),
      null,
    );
    NodeAssert.equal(
      parseShelfOrder({ open: ["stars"], closed: ["unknown"] }, PANEL_SHELVES),
      null,
    );
  });

  NodeTest.test(
    "keeps the maximized shelf, minimized by another opened or by its close, none in a v3 order",
    () => {
      const maximized = maximizeIn(DEFAULT_SHELF_ORDER, "inbox");
      NodeAssert.equal(
        parseShelfOrder(JSON.parse(JSON.stringify(maximized)), PANEL_SHELVES)?.maximized,
        "inbox",
      );
      // An order v3 saved, before shelves maximized.
      NodeAssert.equal(
        parseShelfOrder({ top: ["stars"], bottom: ["working"], closed: [] }, PANEL_SHELVES)
          ?.maximized,
        null,
      );
      NodeAssert.equal(
        parseShelfOrder({ top: ["stars"], bottom: [], closed: ["stars"], maximized: "stars" }, [
          "stars",
        ]),
        null,
      );
      NodeAssert.equal(openIn(maximized, "inbox"), maximized);
      NodeAssert.equal(openIn(maximized, "working").maximized, null);
      const closed = closeIn(maximized, "settled");
      NodeAssert.equal(openIn(closed, "settled").maximized, null);
      NodeAssert.equal(closed.maximized, "inbox");
      NodeAssert.equal(closeIn(maximized, "inbox").maximized, null);
      NodeAssert.equal(maximizeIn(maximized, null).maximized, null);
      NodeAssert.throws(() => maximizeIn(closed, "settled"));
    },
  );
});

NodeTest.describe("draftCards", () => {
  NodeTest.test(
    "puts the selected draft first while it is empty, and leaves out drafts of environments not held",
    () => {
      const drafts = [draft("full"), draft("elsewhere", "gone")];
      const projects = (selected: string) =>
        draftCards(drafts, { environmentId: "env", projectId: selected }, new Set(["env"])).map(
          (each) => each.projectId,
        );
      NodeAssert.deepEqual(projects("empty"), ["empty", "full"]);
      NodeAssert.deepEqual(projects("full"), ["full"]);
    },
  );

  NodeTest.test("leaves out a Star's draft", () => {
    const drafts = [draft("full"), draft("star")];
    const cards = draftCards(
      drafts,
      undefined,
      new Set(["env"]),
      (each) => each.projectId === "star",
    );
    NodeAssert.deepEqual(
      cards.map((each) => each.projectId),
      ["full"],
    );
  });
});

NodeTest.describe("explorerEntries", () => {
  NodeTest.test(
    "lists each environment's row with its files nested under it while several are held",
    () => {
      const entries = explorerEntries(
        ["env", "other"],
        [file("other", "/b.ts"), file("gone", "/c.ts"), file("env", "/a.ts")],
      );
      NodeAssert.deepEqual(
        entries.map((entry) => (entry.kind === "file" ? [entry.key, entry.nested] : [entry.key])),
        [
          ["environment:env"],
          ["pult://env/a.ts", true],
          ["environment:other"],
          ["pult://other/b.ts", true],
          ["pult://gone/c.ts", false],
        ],
      );
    },
  );

  NodeTest.test("has no environment row while one is held, nor nests its files", () => {
    const entries = explorerEntries(["env"], [file("gone", "/c.ts"), file("env", "/a.ts")]);
    NodeAssert.deepEqual(
      entries.map((entry) => (entry.kind === "file" ? [entry.key, entry.nested] : [entry.key])),
      [
        ["pult://env/a.ts", false],
        ["pult://gone/c.ts", false],
      ],
    );
  });
});
