// `node --test src/extensions/ui.test.ts`
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { ExtensionItems, posterLanding, type Transport } from "./ui.ts";

const row = (key: string, shelf = "inbox", extra: Record<string, unknown> = {}) => ({
  key,
  shelf,
  title: `Ask ${key}`,
  poster: { thread: "t1" },
  status: { icon: "comment-unresolved", label: "Asked" },
  actions: [
    {
      id: "snooze",
      label: "Snooze",
      icon: "clock",
      input: { kind: "instant", label: "Snooze until" },
    },
    { id: "settle", label: "Settle", icon: "check", text: true },
  ],
  open: {
    page: {
      turns: [{ file: "/q.md", author: { thread: "t1" }, at: "2026-11-28T11:00:00.000Z" }],
      reply: { project: "p1", chips: [{ label: "Yes", text: "Yes" }] },
    },
  },
  ...extra,
});

/** A row whose snooze, settle and reply box declare what they do to it. */
const declaring = (key: string, extra: Record<string, unknown> = {}) => {
  const base = row(key);
  const [snooze, settle] = base.actions;
  return row(key, "inbox", {
    actions: [
      {
        ...snooze,
        then: {
          shelf: "snoozed",
          status: { icon: "bell-slash", label: "Snoozed", time: { of: "input", as: "clock" } },
        },
      },
      {
        ...settle,
        then: {
          shelf: "settled",
          status: { icon: "check", label: "Settled", time: { of: "click", as: "age" } },
        },
      },
    ],
    open: {
      page: {
        ...base.open.page,
        reply: {
          ...base.open.page.reply,
          then: {
            shelf: "working",
            status: { icon: "comment", label: "Replied", time: { of: "click", as: "age" } },
          },
        },
      },
    },
    ...extra,
  });
};

const CLICK = Date.parse("2026-11-28T12:00:00.000Z");

function items(order: ReadonlyArray<string> = ["env", "other"]) {
  const warnings: string[] = [];
  const model = new ExtensionItems(
    (message) => warnings.push(message),
    () => order,
    () => CLICK,
  );
  return { model, warnings };
}

/** A transport whose every call waits for the test to answer or refuse it. */
function held() {
  const sent: unknown[] = [];
  let answer = () => {};
  let refuse = (_error: Error) => {};
  let arrived = () => {};
  const wait = <A>(value: A) =>
    new Promise<A>((resolve, reject) => {
      answer = () => resolve(value);
      refuse = reject;
    });
  const transport: Transport = {
    act: (environmentId, input) => {
      sent.push({ environmentId, ...input });
      return wait(undefined);
    },
    send: (environmentId, input) => {
      sent.push({ environmentId, ...input });
      const waiting = wait({});
      arrived();
      return waiting;
    },
  };
  return {
    transport,
    sent,
    answer: () => answer(),
    refuse: (error: Error) => refuse(error),
    /** The next send reaching the transport. */
    nextSend: () => new Promise<void>((resolve) => (arrived = resolve)),
  };
}

const message = {
  text: "Yes",
  attachments: [],
  model: null,
  runtimeMode: null,
  interactionMode: null,
};

const keys = (model: ExtensionItems) =>
  model.rows().map((page) => `${page.environmentId}/${page.extension}/${page.row.key}`);

NodeTest.describe("ExtensionItems", () => {
  NodeTest.test(
    "holds each list as published, in the environments' order and by extension, and lets an emptied or forgotten one go",
    () => {
      const { model } = items();
      model.apply("other", { extension: "a", slot: "shelf-row", items: [row("x")] });
      model.apply("env", { extension: "b", slot: "shelf-row", items: [row("y"), row("z")] });
      model.apply("env", { extension: "a", slot: "shelf-row", items: [row("w")] });
      NodeAssert.deepEqual(keys(model), ["env/a/w", "env/b/y", "env/b/z", "other/a/x"]);
      // A change replaces the extension's whole list.
      model.apply("env", { extension: "b", slot: "shelf-row", items: [row("z", "snoozed")] });
      NodeAssert.deepEqual(keys(model), ["env/a/w", "env/b/z", "other/a/x"]);
      NodeAssert.equal(model.row("env", "b", "z")?.row.shelf, "snoozed");
      model.apply("env", { extension: "a", slot: "shelf-row", items: [] });
      model.forget("other");
      NodeAssert.deepEqual(keys(model), ["env/b/z"]);
      // A row is gone once its own extension answered without it, told though no row changed.
      NodeAssert.equal(model.answeredOn("other"), false);
      let told = 0;
      model.subscribe(() => told++);
      model.apply("other", { extension: "b", slot: "shelf-row", items: [] });
      NodeAssert.deepEqual(
        [model.answeredOn("other"), model.answeredOn("other", "a"), told],
        [true, false, 1],
      );
      model.apply("other", { extension: "a", slot: "shelf-row", items: [] });
      NodeAssert.deepEqual([model.answeredOn("other", "a"), told], [true, 2]);
    },
  );

  NodeTest.test(
    "skips an unknown slot and drops the list of an undecodable item, each logged once",
    () => {
      const { model, warnings } = items();
      model.apply("env", { extension: "a", slot: "shelf-row", items: [row("x")] });
      model.apply("env", { extension: "a", slot: "tab", items: [{ key: "t" }] });
      model.apply("env", { extension: "a", slot: "tab", items: [{ key: "t" }] });
      NodeAssert.deepEqual(keys(model), ["env/a/x"]);
      model.apply("env", { extension: "a", slot: "shelf-row", items: [row("x"), { key: "y" }] });
      model.apply("env", { extension: "a", slot: "shelf-row", items: [{ key: "y" }] });
      NodeAssert.deepEqual(keys(model), []);
      NodeAssert.equal(warnings.length, 2);
      NodeAssert.match(warnings[0]!, /slot "tab"/);
      NodeAssert.match(warnings[1]!, /does not decode/);
    },
  );

  NodeTest.test(
    "holds an action that declares nothing pending until its answer, one at a time, and hands back a refusal's words; an instant's value is sent",
    async () => {
      const { model } = items();
      model.apply("env", { extension: "a", slot: "shelf-row", items: [row("x")] });
      const page = model.row("env", "a", "x")!;
      const sent: unknown[] = [];
      let answer = () => {};
      let refuse = (_error: Error) => {};
      const transport: Transport = {
        act: (environmentId, input) => {
          sent.push({ environmentId, ...input });
          return new Promise((resolve, reject) => {
            answer = resolve;
            refuse = reject;
          });
        },
        send: () => Promise.reject(new Error("unused")),
      };
      const until = "2026-11-27T09:00:00.000Z";
      const snoozing = model.act(transport, page, "snooze", until);
      NodeAssert.equal(model.pendingOf(page), "snooze");
      // Another action waits for the first to answer.
      NodeAssert.equal(await model.act(transport, page, "settle"), null);
      NodeAssert.deepEqual(sent, [
        {
          environmentId: "env",
          extension: "a",
          slot: "shelf-row",
          key: "x",
          action: "snooze",
          value: until,
        },
      ]);
      answer();
      NodeAssert.equal(await snoozing, null);
      NodeAssert.equal(model.pendingOf(page), undefined);
      const settling = model.act(transport, page, "settle");
      NodeAssert.equal(model.pendingOf(page), "settle");
      NodeAssert.equal("value" in (sent[1] as object), false);
      refuse(new Error("not now"));
      NodeAssert.equal(await settling, "not now");
      NodeAssert.equal(model.pendingOf(page), undefined);
    },
  );

  NodeTest.test(
    "draws a declared action at the click and holds it, over publishes leaving the row and an answer arriving first, until the row's own publish",
    async () => {
      const { model, warnings } = items();
      model.apply("env", { extension: "a", slot: "shelf-row", items: [declaring("x")] });
      const call = held();
      const until = "2026-11-29T09:00:00.000Z";
      const snoozing = model.act(call.transport, model.row("env", "a", "x")!, "snooze", until);
      // Its new shelf and status, the input's value its time, and no actions to offer.
      const drawn = model.row("env", "a", "x")!;
      NodeAssert.deepEqual(
        [drawn.row.shelf, drawn.row.status, drawn.row.actions],
        ["snoozed", { icon: "bell-slash", label: "Snoozed", time: { at: until, as: "clock" } }, []],
      );
      NodeAssert.equal(model.pendingOf(drawn), undefined);
      NodeAssert.equal(call.sent.length, 1);
      // Another row's publish leaves it drawn, and so does the answer.
      const other = { extension: "a", slot: "shelf-row", items: [declaring("x"), row("y")] };
      model.apply("env", other);
      call.answer();
      NodeAssert.equal(await snoozing, null);
      NodeAssert.equal(model.row("env", "a", "x")?.row.shelf, "snoozed");
      NodeAssert.deepEqual(model.row("env", "a", "x")?.row.actions, []);
      // The row's own publish ends it, whatever it says.
      model.apply("env", {
        extension: "a",
        slot: "shelf-row",
        items: [declaring("x", { shelf: "working" }), row("y")],
      });
      NodeAssert.equal(model.row("env", "a", "x")?.row.shelf, "working");
      NodeAssert.equal(model.row("env", "a", "x")?.row.actions.length, 2);
      NodeAssert.deepEqual(warnings, []);
      // A publish ahead of the answer ends it too, and the row's new actions are offered at once.
      const settling = model.act(call.transport, model.row("env", "a", "x")!, "settle");
      model.apply("env", {
        extension: "a",
        slot: "shelf-row",
        items: [declaring("x", { shelf: "settled" }), row("y")],
      });
      const settled = model.row("env", "a", "x")!;
      NodeAssert.equal(settled.row.actions.length, 2);
      NodeAssert.equal(model.pendingOf(settled), undefined);
      call.answer();
      NodeAssert.equal(await settling, null);
      NodeAssert.equal(model.row("env", "a", "x")?.row.shelf, "settled");
      NodeAssert.deepEqual(warnings, []);
    },
  );

  NodeTest.test(
    "redraws a refused one as published, with the refusal's words, and a send's the same; the click's instant is its time",
    async () => {
      const { model } = items();
      model.apply("env", { extension: "a", slot: "shelf-row", items: [declaring("x")] });
      const call = held();
      const settling = model.act(call.transport, model.row("env", "a", "x")!, "settle");
      NodeAssert.deepEqual(model.row("env", "a", "x")?.row.status, {
        icon: "check",
        label: "Settled",
        time: { at: "2026-11-28T12:00:00.000Z", as: "age" },
      });
      call.refuse(new Error("asked again meanwhile"));
      NodeAssert.equal(await settling, "asked again meanwhile");
      NodeAssert.equal(model.row("env", "a", "x")?.row.shelf, "inbox");
      // A reply box's send draws its `then`, and a refused one throws its words.
      const name = { environmentId: "env", extension: "a", key: "x" };
      const sending = model.send(call.transport, name, message, "/q.md");
      NodeAssert.equal(model.row("env", "a", "x")?.row.shelf, "working");
      call.refuse(new Error("not here"));
      await NodeAssert.rejects(sending, /not here/);
      NodeAssert.equal(model.row("env", "a", "x")?.row.shelf, "inbox");
      const sent = model.send(call.transport, name, message, "/q.md");
      call.answer();
      NodeAssert.deepEqual(await sent, {});
      NodeAssert.equal(model.row("env", "a", "x")?.row.shelf, "working");
    },
  );

  NodeTest.test(
    "draws a reply box's send out of Settled, naming the last turn shown, until a publish adds its turn, even one that leaves the row where it was",
    async () => {
      const { model, warnings } = items();
      const turn = (file: string) => ({
        file,
        author: { user: true },
        at: "2026-11-28T11:00:00.000Z",
      });
      const paged = (shelf: string, ...files: ReadonlyArray<string>) => ({
        extension: "a",
        slot: "shelf-row",
        items: [
          row("x", shelf, {
            open: {
              page: {
                turns: files.map(turn),
                reply: {
                  project: "p1",
                  chips: [],
                  then: { shelf: "working", status: { icon: "comment", label: "Replied" } },
                },
              },
            },
          }),
        ],
      });
      const shelf = () => model.row("env", "a", "x")?.row.shelf;
      const name = { environmentId: "env", extension: "a", key: "x" };
      const call = held();
      model.apply("env", paged("settled", "/1.md"));
      const sending = model.send(call.transport, name, message, "/1.md");
      NodeAssert.equal((call.sent[0] as { last?: string }).last, "/1.md");
      NodeAssert.equal(shelf(), "working");
      model.apply("env", paged("working", "/1.md", "/2.md"));
      call.answer();
      await sending;
      NodeAssert.equal(shelf(), "working");
      // One that crossed a newer turn: the handler leaves the row in Inbox, its turn added before the answer or after it.
      for (const answeredFirst of [false, true]) {
        model.apply("env", paged("inbox", "/1.md"));
        const crossed = model.send(call.transport, name, message, "/0.md");
        NodeAssert.equal(shelf(), "working");
        if (answeredFirst) {
          call.answer();
          await crossed;
        }
        model.apply("env", paged("inbox", "/1.md", "/2.md"));
        NodeAssert.equal(shelf(), "inbox");
        call.answer();
        await crossed;
        NodeAssert.equal(shelf(), "inbox");
      }
      NodeAssert.deepEqual(warnings, []);
    },
  );

  NodeTest.test(
    "sends one reply of a row at a time, from before its message is made, and again once it is answered, refused or not made",
    async () => {
      const { model } = items();
      model.apply("env", { extension: "a", slot: "shelf-row", items: [row("x"), row("y")] });
      const name = { environmentId: "env", extension: "a", key: "x" };
      const call = held();
      let made = 0;
      let make = () => {};
      const slow = () => new Promise<typeof message>((resolve) => (make = () => resolve(message)));
      let told = 0;
      model.subscribe(() => told++);
      const first = model.reply(call.transport, name, "/1.md", slow);
      NodeAssert.deepEqual([model.replying(name), told], [true, 1]);
      // Another view of the same row's draft: refused before its message is made. Another row's is sent.
      await NodeAssert.rejects(
        model.reply(call.transport, name, "/1.md", () => Promise.resolve((made++, message))),
        /already on its way/,
      );
      NodeAssert.deepEqual([made, model.replying({ ...name, key: "y" })], [0, false]);
      const firstSent = call.nextSend();
      make();
      await firstSent;
      call.answer();
      await first;
      NodeAssert.equal(model.replying(name), false);
      const secondSent = call.nextSend();
      const refused = model.reply(call.transport, name, "/1.md", () => Promise.resolve(message));
      await secondSent;
      call.refuse(new Error("not here"));
      await NodeAssert.rejects(refused, /not here/);
      NodeAssert.equal(model.replying(name), false);
      await NodeAssert.rejects(
        model.reply(call.transport, name, "/1.md", () => Promise.reject(new Error("no upload"))),
        /no upload/,
      );
      NodeAssert.equal(model.replying(name), false);
      NodeAssert.equal(call.sent.length, 2);
    },
  );

  NodeTest.test(
    "draws as published a row answered and never published, warning once per extension, and forgets one drawn with its environment",
    async () => {
      const { model, warnings } = items();
      const list = { extension: "a", slot: "shelf-row", items: [declaring("x"), declaring("y")] };
      model.apply("env", list);
      const call = held();
      for (const key of ["x", "y"]) {
        const settling = model.act(call.transport, model.row("env", "a", key)!, "settle");
        call.answer();
        await settling;
        NodeAssert.equal(model.row("env", "a", key)?.row.shelf, "settled");
        model.apply("env", list);
        NodeAssert.equal(model.row("env", "a", key)?.row.shelf, "inbox");
      }
      NodeAssert.equal(warnings.length, 1);
      NodeAssert.match(warnings[0]!, /declared what an action or a send does to its row "x"/);
      // An environment forgotten takes the row drawn and its pending mark: its next snapshot is the state.
      void model.act(call.transport, model.row("env", "a", "x")!, "settle");
      model.forget("env");
      model.apply("env", list);
      const page = model.row("env", "a", "x")!;
      NodeAssert.equal(page.row.shelf, "inbox");
      NodeAssert.equal(model.pendingOf(page), undefined);
    },
  );
  NodeTest.test(
    "sends a page's seen with the last turn shown, once per turn, again after a refusal; a page without one sends nothing",
    async () => {
      const { model } = items();
      const channel = row("channel:planning", "channels", {
        inbox: true,
        poster: { label: "Vega", icon: "comment-discussion" },
        actions: [],
        open: { page: { ...row("x").open.page, seen: "seen" } },
      });
      model.apply("env", { extension: "a", slot: "shelf-row", items: [channel, row("ask")] });
      NodeAssert.deepEqual(model.row("env", "a", "channel:planning")?.row.poster, {
        label: "Vega",
        icon: "comment-discussion",
      });
      const name = { environmentId: "env", extension: "a", key: "channel:planning" };
      const call = held();
      const first = model.seen(call.transport, name, "/q.md");
      call.answer();
      NodeAssert.equal(await first, null);
      NodeAssert.equal(await model.seen(call.transport, name, "/q.md"), null);
      NodeAssert.deepEqual(call.sent, [
        {
          environmentId: "env",
          extension: "a",
          slot: "shelf-row",
          key: "channel:planning",
          action: "seen",
          value: "/q.md",
        },
      ]);
      const refused = model.seen(call.transport, name, "/r.md");
      call.refuse(new Error("The page is seen up to one of its turns' files."));
      NodeAssert.equal(await refused, "The page is seen up to one of its turns' files.");
      const again = model.seen(call.transport, name, "/r.md");
      call.answer();
      await again;
      NodeAssert.equal(call.sent.length, 3);
      await model.seen(call.transport, { ...name, key: "ask" }, "/q.md");
      NodeAssert.equal(call.sent.length, 3);
    },
  );
});

NodeTest.describe("posterLanding", () => {
  // The decision takes no conversation, so a channel in a fresh one, which the page's Stars do not
  // know yet, opens where an open one does.
  const star = { id: "s1", defaultChannel: "desk" };

  NodeTest.test("opens a default channel on the Star's tab, open or fresh", () => {
    NodeAssert.deepEqual(posterLanding({ star: "s1", channel: "desk" }, star), {
      kind: "star",
      star: "s1",
    });
  });

  NodeTest.test("opens another channel on that channel's tab, open or fresh", () => {
    NodeAssert.deepEqual(posterLanding({ star: "s1", channel: "main" }, star), {
      kind: "channel",
      star: "s1",
      slug: "main",
    });
  });

  NodeTest.test("opens a thread poster, and a Star the page does not hold, on the thread", () => {
    NodeAssert.deepEqual(posterLanding({ thread: "t1" }, undefined), { kind: "thread" });
    NodeAssert.deepEqual(posterLanding({ star: "gone", channel: "desk" }, undefined), {
      kind: "thread",
    });
  });
});
