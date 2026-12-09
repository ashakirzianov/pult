import { deliver, fake, pult, test } from "@pult/watcher";

import channel, {
  finishOnboarding,
  handoff,
  launch,
  post,
  remind,
  report,
  SERVER_TOOLS,
  type Value,
} from "./main.ts";

const same = (actual: unknown, expected: unknown) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}.`);
};

const NOW = "2026-12-08T12:00:00.000Z";
const LATER = "2026-12-08T12:30:00.000Z";
const EARLIER = "2026-12-08T11:00:00.000Z";
const FOLDER = "/stars/lyra.star";
const STAR_TAG = "pult:child:star:star-1";
/** As an inline tool's call is told: the calling thread, on its environment. */
const FROM = { source: "pult@env-1", subject: "thread-1" };
const AS_THREAD_1 = { id: "thread-1", environment: "env-1" };

const CLAUDE = {
  instanceId: "claudeAgent",
  driver: "claudeAgent",
  displayName: null,
  models: [{ id: "claude-opus-5-5", name: "Opus 5.5" }],
};
const CODEX = {
  instanceId: "codex",
  driver: "codex",
  displayName: null,
  models: [{ id: "gpt-5.5", name: "GPT-5.5" }],
};

const thread = (
  id: string,
  status: string,
  promptCacheExpiresAt: string | null,
  tags: ReadonlyArray<string> = [STAR_TAG],
) => ({
  id,
  projectId: "project-1",
  worktreePath: null,
  settledAt: null,
  archivedAt: null,
  deletedAt: null,
  title: "#main",
  tags,
  status,
  createdAt: EARLIER,
  updatedAt: EARLIER,
  promptCacheExpiresAt,
});

type Threads = Record<string, ReturnType<typeof thread>>;

/** A server of one Star whose threads are `threads`, by id; each launch makes `thread-<n>`. */
const server = (
  threads: Threads = {},
  {
    providers = [CLAUDE],
    state = {},
  }: {
    readonly providers?: ReadonlyArray<typeof CLAUDE>;
    readonly state?: Readonly<Record<string, Value>>;
  } = {},
) => {
  let launched = 0;
  return fake<Value>({
    state,
    pult: {
      "star.get": () => ({ id: "star-1", name: "Lyra", folder: FOLDER }),
      "models.list": () => providers,
      "limits.get": () => ({ now: NOW, accounts: [], notices: [] }),
      "threads.get": ({ threadId }) => threads[threadId] ?? null,
      "threads.launch": () => ({ threadId: `thread-${++launched}`, resumed: false }),
      "channels.post": () => ({ file: "/channels/main.channel/messages.conversation/f.md" }),
    },
  });
};

const READS = [
  "state.get",
  "pult.threads.get",
  "pult.star.get",
  "pult.models.list",
  "pult.limits.get",
];

/** The calls made but reads, with their inputs. */
const acts = (context: ReturnType<typeof server>) =>
  context.calls.filter((each) => !READS.includes(each.call)).map((each) => [each.call, each.input]);

/** A message posted to `channel`, told as the channels source tells it: its id is the message's name. */
const postIn = (
  context: ReturnType<typeof server>,
  channelSlug: string,
  name: string,
  text: string,
  thread: string | null = null,
  author = "anton",
) =>
  deliver(
    channel,
    pult.channels.posted({}),
    {
      channel: channelSlug,
      file: `/channels/${channelSlug}.channel/messages.conversation/${name}`,
      author,
      thread,
      environment: thread === null ? null : "env-1",
      text,
    },
    context,
    { id: name, subject: channelSlug, time: NOW },
  );

const ended = (
  context: ReturnType<typeof server>,
  threadId: string,
  runId: string,
  outcome: "completed" | "interrupted" | "limited" = "completed",
  time = NOW,
) =>
  deliver(
    channel,
    pult.threads.runEnded({}),
    { threadId, runId, messageId: "m", outcome },
    context,
    { source: "pult@env-1", subject: threadId, time },
  );

const INLINE = (home: string) => [
  { name: "post", bound: { home } },
  { name: "handoff", bound: { home } },
  { name: "launch", bound: { home } },
  { name: "remind", bound: { home } },
];

test("main's first post launches its thread in roles/onboarding, another channel's in roles/channel; the thread's own post starts nothing, and one while it works is queued to it", async () => {
  const threads: Threads = {};
  const context = server(threads);
  await postIn(context, "main", "1.md", "Hello");
  await postIn(context, "ops", "1.md", "Disk?");
  same(acts(context), [
    [
      "pult.threads.launch",
      {
        key: "post:main/1.md",
        path: `${FOLDER}/roles/onboarding`,
        title: "Onboarding",
        message: `Read \`${FOLDER}/roles/AGENTS.md\` and \`${FOLDER}/roles/onboarding/AGENTS.md\` first: they say who you are and how you work.\n\nYour channel is \`main\`.\n\nanton in main:\n\nHello`,
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
        runtimeMode: "full-access",
        tools: [...INLINE("main"), { name: "finish_onboarding" }, ...SERVER_TOOLS],
      },
    ],
    [
      "state.set",
      {
        key: "thread:thread-1",
        value: { channel: "main", worker: false, reported: false, ended: null },
      },
    ],
    [
      "state.set",
      {
        key: "channel:main",
        value: { thread: "thread-1", launchedFor: "post:main/1.md", handoff: null, asked: false },
      },
    ],
    [
      "pult.threads.launch",
      {
        key: "post:ops/1.md",
        path: `${FOLDER}/roles/channel`,
        title: "#ops",
        message: `Read \`${FOLDER}/roles/AGENTS.md\` and \`${FOLDER}/roles/channel/AGENTS.md\` first: they say who you are and how you work.\n\nYour channel is \`ops\`.\n\nanton in ops:\n\nDisk?`,
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
        runtimeMode: "full-access",
        tools: [...INLINE("ops"), ...SERVER_TOOLS],
      },
    ],
    [
      "state.set",
      {
        key: "thread:thread-2",
        value: { channel: "ops", worker: false, reported: false, ended: null },
      },
    ],
    [
      "state.set",
      {
        key: "channel:ops",
        value: { thread: "thread-2", launchedFor: "post:ops/1.md", handoff: null, asked: false },
      },
    ],
  ]);

  // Told again, as after a crash before its cursor moved: the thread it launched is not sent it.
  threads["thread-1"] = thread("thread-1", "running", null);
  const again = server(threads, { state: context.stored });
  await postIn(again, "main", "1.md", "Hello");
  await postIn(again, "main", "2.md", "Hi!", "thread-1", "anton+lyra");
  same(acts(again), []);

  const queued = server(threads, {
    state: {
      ...context.stored,
      "channel:main": {
        thread: "thread-1",
        launchedFor: "post:main/1.md",
        handoff: null,
        asked: true,
      },
    },
  });
  await postIn(queued, "main", "3.md", "And?", "thread-9");
  same(acts(queued), [
    [
      "pult.threads.send",
      {
        key: "post:main/3.md",
        threadId: "thread-1",
        message: "anton (thread thread-9) in main:\n\nAnd?",
      },
    ],
    [
      "state.set",
      {
        key: "channel:main",
        value: { thread: "thread-1", launchedFor: "post:main/1.md", handoff: null, asked: false },
      },
    ],
  ]);
});

test("a post finding its thread cold launches a fresh one in roles/channel once onboarding is done, carrying the handoff", async () => {
  const cold = { thread: "thread-0", launchedFor: "post:main/0.md", handoff: null, asked: false };
  const before = server({}, { state: { "channel:main": cold } });
  same(await deliver(channel, finishOnboarding, {}, before, FROM), { done: true });
  same(Object.keys(before.stored), ["channel:main", "onboarded"]);

  const threads = { "thread-0": thread("thread-0", "completed", EARLIER) };
  const state = {
    ...before.stored,
    "channel:main": { ...cold, handoff: "Waiting on the deploy." },
  };
  const context = server(threads, { providers: [CODEX], state });
  await postIn(context, "main", "4.md", "Deployed?");
  const [[call, input]] = acts(context) as [[string, { path: string; message: string }]];
  same([call, input.path], ["pult.threads.launch", `${FOLDER}/roles/channel`]);
  same(
    input.message,
    [
      `Read \`${FOLDER}/roles/AGENTS.md\` and \`${FOLDER}/roles/channel/AGENTS.md\` first: they say who you are and how you work.`,
      "Your channel is `main`.",
      "Your channel's previous thread handed over:\n\nWaiting on the deploy.",
      "anton in main:\n\nDeployed?",
    ].join("\n\n"),
  );
  same(context.stored["channel:main"], {
    thread: "thread-1",
    launchedFor: "post:main/4.md",
    handoff: null,
    asked: false,
  });
});

test("post writes to its channel, or another, as the calling thread", async () => {
  const context = server();
  same(
    await deliver(channel, post, { home: "main", text: "Done." }, context, {
      ...FROM,
      id: "call-1",
    }),
    { channel: "main", file: "/channels/main.channel/messages.conversation/f.md" },
  );
  await deliver(channel, post, { home: "main", text: "For you.", channel: "ops" }, context, {
    ...FROM,
    id: "call-2",
  });
  same(acts(context), [
    [
      "pult.channels.post",
      { key: "reply:call-1", channel: "main", text: "Done.", thread: AS_THREAD_1 },
    ],
    [
      "pult.channels.post",
      { key: "reply:call-2", channel: "ops", text: "For you.", thread: AS_THREAD_1 },
    ],
  ]);
});

test("a worker launched with report alone reports as itself, and each run it ends without a report is told once", async () => {
  const context = server();
  const work = {
    home: "ops",
    folder: "/work/disk",
    title: "Disk",
    message: "Free the disk; report what went.",
  };
  same(
    await deliver(channel, launch, { ...work, purpose: "build" }, context, {
      ...FROM,
      id: "call-1",
    }),
    { threadId: "thread-1" },
  );
  for (const wrong of [
    { purpose: "toString" },
    { purpose: "build", folder: "work/disk" },
    { purpose: "build", title: "Disk\nfree" },
    { purpose: "build", message: "  " },
  ]) {
    let refused = "";
    await deliver(
      channel,
      launch,
      { ...work, ...wrong } as typeof work & { purpose: "build" },
      context,
    ).catch((error: unknown) => (refused = String(error)));
    same([wrong, refused.length > 0], [wrong, true]);
  }

  await ended(context, "thread-1", "run-1", "limited");
  await ended(context, "thread-1", "run-1", "interrupted");
  await ended(context, "thread-1", "run-1", "interrupted");
  await deliver(channel, report, { home: "ops", text: "Freed 4 GB." }, context, {
    ...FROM,
    id: "call-2",
  });
  await ended(context, "thread-1", "run-2");
  await ended(context, "thread-1", "run-3");
  const worker = (reported: boolean, ended: string | null) => ({
    key: "thread:thread-1",
    value: { channel: "ops", worker: true, reported, ended },
  });
  const silent = (run: string, how: string) => ({
    key: `ended:thread-1/${run}`,
    channel: "ops",
    text: `The worker \`thread-1\`'s run ${how}, and it left no report. \`t3_thread_read\` shows what it did.`,
  });
  same(acts(context), [
    [
      "pult.threads.launch",
      {
        key: "worker:call-1",
        path: "/work/disk",
        title: "Disk",
        message: "Free the disk; report what went.",
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
        runtimeMode: "full-access",
        tools: [{ name: "report", bound: { home: "ops" } }],
      },
    ],
    ["state.set", worker(false, null)],
    ["pult.channels.post", silent("run-1", "was interrupted")],
    ["state.set", worker(false, "run-1")],
    [
      "pult.channels.post",
      { key: "report:call-2", channel: "ops", text: "Freed 4 GB.", thread: AS_THREAD_1 },
    ],
    ["state.set", worker(true, "run-1")],
    ["state.set", worker(false, "run-2")],
    ["pult.channels.post", silent("run-3", "completed")],
    ["state.set", worker(false, "run-3")],
  ]);
});

test("a thread of the Star waiting on the user is told to its channel, one the watcher did not launch to main, each as written for it, and another's not at all", async () => {
  const threads = {
    "thread-8": thread("thread-8", "waiting", null),
    "thread-9": thread("thread-9", "waiting", null, []),
  };
  const context = server(threads, {
    state: { "thread:thread-1": { channel: "ops", worker: true, reported: false, ended: null } },
  });
  for (const [threadId, kind] of [
    ["thread-1", "approval"],
    ["thread-8", "question"],
    ["thread-9", "secret"],
  ] as const)
    await deliver(channel, pult.threads.waiting({}), { threadId, requestId: "r", kind }, context, {
      source: "pult@env-1",
      subject: threadId,
    });
  same(acts(context), [
    [
      "pult.channels.post",
      {
        key: "waiting:thread-1/r",
        channel: "ops",
        text: "The thread `thread-1` waits on the user for an approval, and does nothing until it has it.",
        thread: AS_THREAD_1,
      },
    ],
    [
      "pult.channels.post",
      {
        key: "waiting:thread-8/r",
        channel: "main",
        text: "The thread `thread-8` waits on the user for an answer to its question, and does nothing until it has it.",
        thread: { id: "thread-8", environment: "env-1" },
      },
    ],
  ]);
});

test("a reminder is kept in state until its timer is due, then written as no thread; an instant the calendar lacks is answered, not set", async () => {
  const context = server();
  const at = "2026-12-11T16:00:00+01:00";
  same(
    await deliver(channel, remind, { home: "main", at, text: "Release notes." }, context, {
      ...FROM,
      id: "call-1",
    }),
    { set: true },
  );
  const [set] = acts(context) as [
    [string, { key: string; at: string; data: Record<string, string> }],
  ];
  same(set, [
    "pult.timers.set",
    {
      key: "remind:call-1",
      at,
      data: { kind: "remind", channel: "main", text: "Release notes." },
    },
  ]);
  await deliver(channel, pult.timers.due({}), set[1].data, context, {
    id: `1 ${set[1].key}`,
    subject: set[1].key,
    time: "2026-12-11T15:00:00.000Z",
  });
  same(acts(context).slice(1), [
    [
      "state.set",
      {
        key: "reminder:remind:call-1",
        value: { at, channel: "main", text: "Release notes." },
      },
    ],
    [
      "pult.channels.post",
      {
        key: "due:1 remind:call-1",
        channel: "main",
        text: "A reminder, due 2026-12-11T15:00:00.000Z:\n\nRelease notes.",
      },
    ],
    ["state.delete", { key: "reminder:remind:call-1" }],
  ]);
  same(context.stored, {});
  const answer = await deliver(
    channel,
    remind,
    { home: "main", at: "2026-02-30T09:00:00Z", text: "Never." },
    context,
    FROM,
  );
  same([answer.set, String(answer.why).includes("ISO instant"), context.stored], [false, true, {}]);
});

test("a channel's thread at rest is asked for a handoff five minutes before its cache expires, once, where its cache outlasts that, and the handoff is kept for the next thread", async () => {
  const threads: Threads = { "thread-1": thread("thread-1", "completed", LATER) };
  const context = server(threads, {
    state: {
      "thread:thread-1": { channel: "main", worker: false, reported: false, ended: null },
      "channel:main": {
        thread: "thread-1",
        launchedFor: "post:main/1.md",
        handoff: null,
        asked: false,
      },
    },
  });
  // A cache that expires within five minutes of the run's end gets no timer.
  await ended(context, "thread-1", "run-1", "completed", "2026-12-08T12:25:00.000Z");
  await ended(context, "thread-1", "run-1");
  const timers = acts(context);
  same(timers, [
    [
      "pult.timers.set",
      {
        key: `handoff:thread-1/${LATER}`,
        at: "2026-12-08T12:25:00.000Z",
        data: { kind: "handoff", channel: "main", thread: "thread-1", expires: LATER },
      },
    ],
  ]);
  const { key, data } = timers[0]![1] as { key: string; data: Record<string, string> };

  const due = () =>
    deliver(channel, pult.timers.due({}), data, context, {
      id: `1 ${key}`,
      subject: key,
      time: "2026-12-08T12:25:00.000Z",
    });
  threads["thread-1"] = thread("thread-1", "running", LATER);
  await due();
  threads["thread-1"] = thread("thread-1", "completed", "2026-12-08T12:40:00.000Z");
  await due();
  threads["thread-1"] = thread("thread-1", "completed", LATER);
  await due();
  await due();
  await ended(context, "thread-1", "run-2");
  await deliver(channel, handoff, { home: "main", text: "Nothing open." }, context, FROM);
  same(
    await deliver(channel, handoff, { home: "main", text: "Stale." }, context, {
      ...FROM,
      subject: "thread-0",
    }),
    { kept: false, why: "You are no longer the thread of the channel main." },
  );
  const asked = (handoff: string | null) => ({
    key: "channel:main",
    value: { thread: "thread-1", launchedFor: "post:main/1.md", handoff, asked: true },
  });
  same(acts(context).slice(1), [
    [
      "pult.threads.send",
      {
        key: `handoff:1 ${key}`,
        threadId: "thread-1",
        message: `Your prompt cache expires at ${LATER}. Call \`handoff\` now with what your channel's next fresh thread would need to carry on. Post nothing unless something is due.`,
      },
    ],
    ["state.set", asked(null)],
    ["state.set", asked("Nothing open.")],
  ]);
});
