import { deliver, fake, pult, test } from "@pult/watcher";

import failures, { type Kept } from "./main.ts";

const same = (actual: unknown, expected: unknown) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}.`);
};

/** A failure of the watcher `channel` on a message in `main`, a user's where `file` is not named. */
const failed = (
  version: string,
  error: string,
  kind: "threw" | "timedOut" = "threw",
  file = "2026-12-08T120000Z-anton.md",
) => ({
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
    data: { channel: "main", file },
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

test("a handler's failure is written to main once, as no thread, and its repeat counted; on a message written here, once per version whatever its error", async () => {
  let written = 0;
  const context = fake<Kept>({
    pult: { "channels.post": () => ({ file: `failure-${++written}.md` }) },
  });
  const fail = (id: string, error: string, file?: string) =>
    deliver(failures, pult.watchers.failed({}), failed("v1", error, "threw", file), context, {
      id,
    });
  await fail("failure-1", "Error: boom");
  await fail("failure-2", "Error: boom");
  // The watcher then fails on each message written here, its error naming the message.
  await fail("ours-1", "Error: boom on failure-1.md", "failure-1.md");
  await fail("ours-2", "Error: boom on failure-2.md", "failure-2.md");
  const line =
    "The watcher `channel` threw on a `pult.channels.posted` event about `main` (version `v1`, attempt 1):";
  same(posts(context.calls), [
    { key: "failure:failure-1", channel: "main", thread: null, line },
    { key: "failure:ours-1", channel: "main", thread: null, line },
  ]);
  const texts = context.calls
    .filter((each) => each.call === "pult.channels.post")
    .map((each) => (each.input as { text: string }).text.split("\n\n").at(-1));
  same(texts, [
    "`pult_watcher_list` shows the watcher's last failures and the path of its record. A repeat of this failure is counted, not written again, save once more if it comes on a message written here.",
    "`pult_watcher_list` shows the watcher's last failures and the path of its record. It failed on a message written here about a failure, so its further failures on such messages, whatever their error, are counted and not written until another version of it loads.",
  ]);
  same(context.stored, {
    "post:failure-1.md": { file: "failure-1.md" },
    [JSON.stringify(["channel", "v1", "Error: boom"])]: { count: 2 },
    "post:failure-2.md": { file: "failure-2.md" },
    [JSON.stringify(["channel", "v1"])]: { count: 2 },
  });
});

test("another version or another error is written again", async () => {
  const context = fake<Kept>({ pult: { "channels.post": () => ({ file: "f.md" }) } });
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
  const context = fake<Kept>({ pult: { "channels.post": () => ({ file: "f.md" }) } });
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
  const context = fake<Kept>({ pult: { "channels.post": () => ({ file: "f.md" }) } });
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
