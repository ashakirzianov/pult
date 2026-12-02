// Run with `node --test view/draftSync.test.ts`.
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import {
  afterSave,
  afterTake,
  type DraftMaps,
  newestEmpty,
  reconcile,
  strategyOf,
  type ServerDraft,
  type SyncedFields,
  touchesAny,
  workspaceOf,
} from "./draftSync.ts";

const fields = (change: Partial<SyncedFields> = {}): SyncedFields => ({
  message: "Let us talk about X.",
  workspaceStrategy: null,
  modelSelection: null,
  runtimeMode: "full-access",
  interactionMode: "default",
  ...change,
});

NodeTest.test("a page not typed in takes the server's change; one typed in saves its own", () => {
  const seen = { server: fields(), local: fields() };
  // An agent changed the text, the user did nothing: the composer takes it.
  NodeAssert.deepEqual(reconcile(fields({ message: "Agent's" }), fields(), seen), {
    take: { message: "Agent's" },
    save: {},
  });
  // The user typed, the server is as seen: the edit is saved.
  NodeAssert.deepEqual(reconcile(fields(), fields({ message: "User's" }), seen), {
    take: {},
    save: { message: "User's" },
  });
  // Both changed the text: the last save wins, the user's being saved now; the agent's model is taken.
  NodeAssert.deepEqual(
    reconcile(
      fields({
        message: "Agent's",
        modelSelection: { instanceId: "codex", model: "gpt" } as never,
      }),
      fields({ message: "User's" }),
      seen,
    ),
    {
      take: { modelSelection: { instanceId: "codex", model: "gpt" } },
      save: { message: "User's" },
    },
  );
  // Nothing changed on either side: nothing to do.
  NodeAssert.deepEqual(reconcile(fields(), fields(), seen), { take: {}, save: {} });
});

NodeTest.test(
  "each side is compared with itself, so the composer's form of a field saves nothing",
  () => {
    // The server says root; the composer holds it as a mode and a branch the live sync wrote.
    const server = fields({ workspaceStrategy: { type: "root" } });
    const local = fields({ workspaceStrategy: { type: "root", branch: "main" } as never });
    NodeAssert.deepEqual(reconcile(server, local, { server, local }), { take: {}, save: {} });
  },
);

NodeTest.test("a launch's workspace goes into the composer and back as the same workspace", () => {
  for (const strategy of [
    { type: "root" },
    { type: "existing_worktree", worktreePath: "/w/x" },
    { type: "worktree", baseRef: "main", startFromOrigin: true },
    { type: "worktree", baseRef: "main", repositories: [{ path: "a" }] },
  ] as const) {
    const workspace = workspaceOf(strategy);
    NodeAssert.ok(workspace !== undefined);
    NodeAssert.deepEqual(strategyOf(workspace), strategy);
  }
  // The project's default leaves the composer's own.
  NodeAssert.equal(workspaceOf(null), undefined);
});

NodeTest.test("taking one field leaves the user's unsaved edit of another to be saved", () => {
  const seen = { server: fields(), local: fields() };
  const model = { instanceId: "codex", model: "gpt" } as never;
  // The user typed; an agent changed the model before the pause ended.
  const local = fields({ message: "User's" });
  const { take, save } = reconcile(fields({ modelSelection: model }), local, seen);
  NodeAssert.deepEqual(take, { modelSelection: model });
  const after = afterTake(seen, take, { ...local, modelSelection: model });
  // The edit is still the user's, saved at the pause.
  NodeAssert.deepEqual(
    reconcile(fields({ modelSelection: model }), { ...local, modelSelection: model }, after).save,
    { message: "User's" },
  );
  NodeAssert.deepEqual(save, { message: "User's" });
});

NodeTest.test("a save's answer gives the composer what an agent changed meanwhile", () => {
  const seen = { server: fields(), local: fields() };
  const model = { instanceId: "codex", model: "gpt" } as never;
  const local = fields({ message: "User's" });
  // The server's answer holds the user's text and the agent's model, which the page had not read.
  const saved = fields({ message: "User's", modelSelection: model });
  const after = afterSave(seen, saved, { message: "User's" }, local);
  NodeAssert.deepEqual(reconcile(saved, local, after), {
    take: { modelSelection: model },
    save: {},
  });
});

NodeTest.test("a page reloaded with what it last saw takes the server's newer text", () => {
  // Kept across the reload: the page last saw the server's first text, and holds it still.
  const seen = { server: fields(), local: fields() };
  NodeAssert.deepEqual(reconcile(fields({ message: "Agent's later" }), fields(), seen), {
    take: { message: "Agent's later" },
    save: {},
  });
});

NodeTest.test("the syncer answers a change of a server draft's entries, and no other", () => {
  const composer = { prompt: "" };
  const before: DraftMaps = {
    draftsByThreadKey: { server: composer, "env:thread": { prompt: "a" } },
    draftThreadsByThreadKey: { server: {} },
    promotedDraftRedirects: {},
  };
  // A keystroke in a thread's composer replaces that composer and the map, no server draft's.
  const keystroke = {
    ...before,
    draftsByThreadKey: { ...before.draftsByThreadKey, "env:thread": { prompt: "ab" } },
  };
  NodeAssert.equal(touchesAny(keystroke, before, ["server"]), false);
  NodeAssert.equal(touchesAny(before, before, ["server"]), false);
  // One in the server draft's composer, or its send, is answered.
  const typed = {
    ...before,
    draftsByThreadKey: { ...before.draftsByThreadKey, server: { prompt: "x" } },
  };
  NodeAssert.equal(touchesAny(typed, before, ["server"]), true);
  const sent = { ...before, promotedDraftRedirects: { server: { threadId: "t" } } };
  NodeAssert.equal(touchesAny(sent, before, ["server"]), true);
  NodeAssert.equal(touchesAny(typed, before, []), false);
});

NodeTest.test("New Thread opens the project's newest draft with no text, else none", () => {
  const draft = (id: string, change: Partial<ServerDraft> = {}): ServerDraft => ({
    id,
    title: "",
    projectId: "p",
    tags: [],
    snoozedUntil: null,
    created: "2026-12-02T00:00:00.000Z",
    ...fields({ message: "" }),
    ...change,
  });
  const now = Date.parse("2026-12-02T10:00:00.000Z");
  const none = () => false;
  // Listed newest first: text on the server, another project and a snooze still on are passed over.
  const listed = [
    draft("written", { message: "Something" }),
    draft("elsewhere", { projectId: "q" }),
    draft("snoozed", { snoozedUntil: "2026-12-02T11:00:00.000Z" }),
    draft("woke", { snoozedUntil: "2026-12-02T09:00:00.000Z" }),
    draft("older"),
  ];
  NodeAssert.equal(newestEmpty(listed, "p", now, none), "woke");
  // Text the page holds and has not saved yet, or a send on its way, counts as text.
  NodeAssert.equal(
    newestEmpty(listed, "p", now, (candidate) => candidate.id === "woke"),
    "older",
  );
  NodeAssert.equal(newestEmpty(listed.slice(0, 3), "p", now, none), null);
});
