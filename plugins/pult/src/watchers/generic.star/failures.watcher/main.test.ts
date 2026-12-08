import { deliver, fake, pult, test } from "@pult/watcher";

import failures, { type Seen } from "./main.ts";

const same = (actual: unknown, expected: unknown) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}.`);
};

const failed = (version: string, error: string, kind: "threw" | "timedOut" = "threw") => ({
  star: "star-1",
  watcher: "channel",
  version,
  kind,
  event: {
    id: "event-1",
    source: "pult@env-1",
    type: "pult.channels.posted",
    subject: "main",
    time: "2026-12-08T12:00:00.000Z",
    data: {},
  },
  error,
  attempt: 1,
});

const load = {
  star: "star-1",
  watcher: "channel",
  version: "v3",
  error: "main.ts(1,1): error",
  running: "v2" as string | null,
};

/** What the context's calls posted, by key and channel, with the text's first line. */
const posts = (calls: ReadonlyArray<{ readonly call: string; readonly input: unknown }>) =>
  calls
    .filter((each) => each.call === "pult.channels.post")
    .map((each) => {
      const { key, channel, text, thread } = each.input as {
        key: string;
        channel: string;
        text: string;
        thread?: unknown;
      };
      return { key, channel, thread: thread ?? null, line: text.split("\n")[0] };
    });

test("a handler's failure is written to main once, as no thread, and its repeat only counted", async () => {
  const context = fake<Seen>({ pult: { "channels.post": () => ({ file: "f.md" }) } });
  await deliver(failures, pult.watchers.failed({}), failed("v1", "Error: boom"), context, {
    id: "failure-1",
  });
  await deliver(failures, pult.watchers.failed({}), failed("v1", "Error: boom"), context, {
    id: "failure-2",
  });
  same(posts(context.calls), [
    {
      key: "failure:failure-1",
      channel: "main",
      thread: null,
      line: "The watcher `channel` threw on a `pult.channels.posted` event about `main` (version `v1`, attempt 1):",
    },
  ]);
  same(context.stored, { [JSON.stringify(["channel", "v1", "Error: boom"])]: { count: 2 } });
});

test("another version or another error is written again", async () => {
  const context = fake<Seen>({ pult: { "channels.post": () => ({ file: "f.md" }) } });
  for (const [version, error] of [
    ["v1", "Error: boom"],
    ["v2", "Error: boom"],
    ["v2", "It ran past its deadline, 1m."],
  ] as const)
    await deliver(
      failures,
      pult.watchers.failed({}),
      failed(version, error, error.startsWith("It ran") ? "timedOut" : "threw"),
      context,
    );
  same(
    posts(context.calls).map(({ line }) => line),
    [
      "The watcher `channel` threw on a `pult.channels.posted` event about `main` (version `v1`, attempt 1):",
      "The watcher `channel` threw on a `pult.channels.posted` event about `main` (version `v2`, attempt 1):",
      "The watcher `channel` ran past its deadline on a `pult.channels.posted` event about `main` (version `v2`, attempt 1):",
    ],
  );
});

test("the error is fenced past any run of backticks in it, and cut where too long for a message", async () => {
  const context = fake<Seen>({ pult: { "channels.post": () => ({ file: "f.md" }) } });
  await deliver(failures, pult.watchers.failed({}), failed("v1", "Refused: ```x```"), context);
  await deliver(
    failures,
    pult.watchers.loadFailed({}),
    { ...load, error: "e".repeat(100_010) },
    context,
  );
  const [fenced, cut] = context.calls
    .filter((each) => each.call === "pult.channels.post")
    .map((each) => (each.input as { text: string }).text.split("\n\n")[1]!);
  same(fenced, "````\nRefused: ```x```\n````");
  same(
    cut,
    `\`\`\`\n${"e".repeat(100_000)}\n… and 10 characters more, in the watcher's record.\n\`\`\``,
  );
});

test("a version that did not load, and a lost subscription, are written once each", async () => {
  const context = fake<Seen>({ pult: { "channels.post": () => ({ file: "f.md" }) } });
  await deliver(failures, pult.watchers.loadFailed({}), load, context, { id: "load-1" });
  await deliver(failures, pult.watchers.loadFailed({}), load, context, { id: "load-2" });
  const first = { ...load, version: "v1", running: null };
  await deliver(failures, pult.watchers.loadFailed({}), first, context, { id: "load-3" });
  const lost = {
    star: "star-1",
    watcher: "channel",
    subscription: "pult.threads.runEnded {}",
    error: "Its cursor is gone.",
  };
  await deliver(failures, pult.watchers.missed({}), lost, context, { id: "missed-1" });
  await deliver(failures, pult.watchers.missed({}), lost, context, { id: "missed-2" });
  same(
    posts(context.calls).map(({ key, line }) => ({ key, line })),
    [
      {
        key: "failure:load-1",
        line: "The watcher `channel`'s version `v3` did not load, and its version `v2` keeps running:",
      },
      {
        key: "failure:load-3",
        line: "The watcher `channel`'s version `v1` did not load, and no version of it runs:",
      },
      {
        key: "failure:missed-1",
        line: "The watcher `channel` lost events of its subscription `pult.threads.runEnded {}`, which hears them from now on:",
      },
    ],
  );
});
