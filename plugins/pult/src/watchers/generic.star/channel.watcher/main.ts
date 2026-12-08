import {
  type Context,
  type Event,
  on,
  pult,
  Schema,
  type State,
  tool,
  watcher,
} from "@pult/watcher";

import { model, type Purpose } from "../lib/model.ts";
import { main } from "../lib/settings.ts";
import { usable } from "../lib/usable.ts";

/**
 * The server's tools a channel's thread gets beside the inline tools below. Yours to edit as you
 * learn what the threads need; `"all"` would give them every tool of the server's.
 */
export const SERVER_TOOLS = [
  // What the Star needs from the user.
  "pult_ask",
  "pult_ask_list",
  "pult_ask_settle",
  // Other threads: a worker's progress, a word to it. A worker's folder is a project of its own,
  // whose id `t3_project_list` gives; `t3_thread_list` lists the thread's own project's threads unless given one.
  "t3_project_list",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_send",
  "pult_usage_limits",
  // This Star's watchers.
  "pult_watcher_list",
  "pult_watcher_check",
  "pult_watcher_guide",
];

/** The purposes a channel's thread may launch a worker for, each a key of the model table in `lib/model.ts`. */
const WORK = ["build", "review", "research"] as const satisfies ReadonlyArray<Purpose>;

/** How every thread launched here runs: the Star works while nobody watches. */
const RUNTIME_MODE = "full-access";

/** How long before a channel's thread's prompt cache expires it is asked for a handoff. */
const HANDOFF_AHEAD_MS = 5 * 60 * 1000;

/** A channel's slug, as `pult.channels.post` takes it. */
const Slug = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,50}$/u));

/** Text with something in it besides blanks, of at most `longest` characters. */
const Filled = (longest: number) =>
  Schema.String.check(Schema.isPattern(/\S/u), Schema.isMaxLength(longest));

/** What a launch binds to each tool of a channel's thread or of a worker: the channel it serves. */
const Home = Schema.Struct({ home: Slug });

/**
 * The thread's reply. Declared the same, character for character, in every watcher of this Star
 * that declares a `post`: a tool's name is one for the whole server, and a watcher whose `post`
 * differs from one already declared has every launch refused.
 */
export const post = tool("post", {
  description:
    "Post a message to your channel, which the user reads: what you say reaches the user only through this tool. Give `channel` to post to another channel instead.",
  input: Schema.Struct({
    text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(120000)).annotate({
      description: "The message, in Markdown, up to 120000 characters.",
    }),
    channel: Schema.optional(
      Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,50}$/u)).annotate({
        description: "Another channel's slug; a slug with no channel yet creates it.",
      }),
    ),
  }),
  bound: Schema.Struct({ home: Schema.String }),
});

export const handoff = tool("handoff", {
  description:
    "Hand over what the next thread of your channel needs to carry on: what you are doing, what you wait on, what you promised, and which files hold your notes. Your channel's next fresh thread starts with your newest handoff. Call it when you are asked to.",
  input: Schema.Struct({ text: Filled(20000) }),
  bound: Home,
});

export const launch = tool("launch", {
  description:
    "Launch a worker: a fresh thread that does one piece of work in `folder`, an absolute path, starting from `message`, on a model picked for `purpose` (build: makes or changes code or documents; review: reads and judges work; research: finds things out). It has none of the server's tools and one of its own, `report`, which posts its report to your channel as a message of its own: say in `message` what to report. If a run of it ends without a report, your channel is told. Answers the worker's thread id.",
  input: Schema.Struct({
    folder: Schema.String.check(Schema.isPattern(/^\//u)),
    title: Schema.String.check(Schema.isPattern(/^[^\n]*\S[^\n]*$/u)).annotate({
      description: "One line.",
    }),
    message: Filled(100000),
    purpose: Schema.Literals(WORK),
  }),
  bound: Home,
});

export const report = tool("report", {
  description:
    "Report your work, in Markdown, to the channel that launched you: it is the only way your result reaches it. Call it once, when the work is done or cannot go on.",
  input: Schema.Struct({
    text: Filled(120000).annotate({ description: "In Markdown, up to 120000 characters." }),
  }),
  bound: Home,
});

export const remind = tool("remind", {
  description:
    "Set a reminder: at `at`, an ISO instant with its offset (`2026-12-24T09:00:00Z`), `text` is written to your channel as a message, which starts work there as any post does. Pass `channel` to write it to another channel. It is written once, and cannot be listed or cancelled.",
  input: Schema.Struct({
    at: Schema.String.check(
      Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/u),
    ),
    // Shorter than a message may be, for the line written over it.
    text: Filled(100000).annotate({ description: "In Markdown, up to 100000 characters." }),
    channel: Schema.optional(Slug),
  }),
  bound: Home,
});

export const finishOnboarding = tool("finish_onboarding", {
  description:
    "Say that onboarding is done: from the next fresh thread of `main` on, `main` is served as any channel is.",
  input: Schema.Struct({}),
});

/** A channel's thread, under `channel:<slug>`. */
export interface ChannelThread {
  readonly thread: string;
  /** The key of the post it was launched for, which a second delivery of that post must not send it again. */
  readonly launchedFor: string;
  /** The newest handoff this thread gave, for the channel's next fresh thread; null before it gives one. */
  readonly handoff: string | null;
  /** It was asked for a handoff and no post came since, so the end of its run sets no timer. */
  readonly asked: boolean;
}

/** A thread this watcher launched, under `thread:<id>`. */
export interface Launched {
  /** The channel it serves, or reports to. */
  readonly channel: string;
  /** Launched through `launch`; else a channel's thread. */
  readonly worker: boolean;
  /** A worker that called `report` since its last run ended. */
  readonly reported: boolean;
  /** The last run of it whose end was handled: `runEnded` is told again for each update of a run. */
  readonly ended: string | null;
}

/** A reminder not yet written, under `reminder:<its timer's key>`. */
export interface Reminder {
  readonly at: string;
  readonly channel: string;
  readonly text: string;
}

/** Under `onboarded`, once onboarding is done. */
export interface Onboarded {
  readonly at: string;
}

export type Value = ChannelThread | Launched | Reminder | Onboarded;

/** What a timer of this watcher's carries. */
type Due =
  | { readonly kind: "remind"; readonly channel: string; readonly text: string }
  | {
      readonly kind: "handoff";
      readonly channel: string;
      readonly thread: string;
      readonly expires: string;
    };

const read = async <A extends Value>(state: State<Value>, key: string) =>
  (await state.get(key)) as A | undefined;

/** The thread an event is about, as a message names its writing thread: a tool's caller, a thread event's thread. */
const writer = (event: Event<unknown>) => {
  if (!event.source.startsWith("pult@"))
    throw new Error(`The event came from ${event.source}, not from a server of Pult's.`);
  return { id: event.subject, environment: event.source.slice("pult@".length) };
};

const WAITS_FOR = {
  approval: "an approval",
  question: "an answer to its question",
  secret: "a secret",
} as const;

const ENDED = {
  completed: "completed",
  failed: "failed",
  interrupted: "was interrupted",
  cancelled: "was cancelled",
} as const;

// A launch picks its model, which may wait on a refresh of the usage limits.
export default watcher({ deadline: "2 minutes" }, [
  // A post starts work in its channel's thread, unless that thread wrote it.
  on(pult.channels.posted({}), async (event, { pult, state }: Context<Value>) => {
    const { channel, author, thread, text } = event.data;
    const current = await read<ChannelThread>(state, `channel:${channel}`);
    if (thread !== null && thread === current?.thread) return;
    // The event's id is the message's name, unique in its channel.
    const key = `post:${channel}/${event.id}`;
    if (current?.launchedFor === key) return;
    const said = `${author}${thread === null ? "" : ` (thread ${thread})`} in ${channel}:\n\n${text}`;
    const live = current && (await pult.threads.get({ threadId: current.thread }));
    if (current && live && usable(live, event.time)) {
      await pult.threads.send({ key, threadId: live.id, message: said });
      if (current.asked) await state.set(`channel:${channel}`, { ...current, asked: false });
      return;
    }
    const onboarded = (await state.get("onboarded")) !== undefined;
    const role = channel === main && !onboarded ? "onboarding" : "channel";
    const { folder } = await pult.star.get();
    const modelSelection = await model(pult, { for: role });
    const providers = await pult.models.list();
    const driver = providers.find((each) => each.instanceId === modelSelection.instanceId)?.driver;
    // Claude Code loads `roles/AGENTS.md` and the role's own by itself; other harnesses are told to.
    const instructions =
      driver === "claudeAgent"
        ? []
        : [
            `Read \`${folder}/roles/AGENTS.md\` and \`${folder}/roles/${role}/AGENTS.md\` first: they say who you are and how you work.`,
          ];
    const handedOver =
      current?.handoff == null
        ? []
        : [`Your channel's previous thread handed over:\n\n${current.handoff}`];
    const home = { home: channel };
    const { threadId } = await pult.threads.launch({
      key,
      path: `${folder}/roles/${role}`,
      title: role === "onboarding" ? "Onboarding" : `#${channel}`,
      message: [...instructions, `Your channel is \`${channel}\`.`, ...handedOver, said].join(
        "\n\n",
      ),
      modelSelection,
      runtimeMode: RUNTIME_MODE,
      tools: [
        post.with(home),
        handoff.with(home),
        launch.with(home),
        remind.with(home),
        ...(role === "onboarding" ? [finishOnboarding] : []),
        ...SERVER_TOOLS,
      ],
    });
    const launched: Launched = { channel, worker: false, reported: false, ended: null };
    await state.set(`thread:${threadId}`, launched);
    const fresh: ChannelThread = {
      thread: threadId,
      launchedFor: key,
      handoff: null,
      asked: false,
    };
    await state.set(`channel:${channel}`, fresh);
  }),

  on(post, async (event, { pult }) => {
    const { home, text, channel } = event.data;
    const to = channel ?? home;
    const { file } = await pult.channels.post({
      key: `reply:${event.id}`,
      channel: to,
      text,
      thread: writer(event),
    });
    return { channel: to, file };
  }),

  on(handoff, async (event, { state }: Context<Value>) => {
    const { home, text } = event.data;
    const current = await read<ChannelThread>(state, `channel:${home}`);
    if (current?.thread !== event.subject)
      return { kept: false, why: `You are no longer the thread of the channel ${home}.` };
    await state.set(`channel:${home}`, { ...current, handoff: text });
    return { kept: true };
  }),

  on(launch, async (event, { pult, state }: Context<Value>) => {
    const { home, folder, title, message, purpose } = event.data;
    const { threadId } = await pult.threads.launch({
      key: `worker:${event.id}`,
      path: folder,
      title,
      message,
      modelSelection: await model(pult, { for: purpose }),
      runtimeMode: RUNTIME_MODE,
      tools: [report.with({ home })],
    });
    const launched: Launched = { channel: home, worker: true, reported: false, ended: null };
    await state.set(`thread:${threadId}`, launched);
    return { threadId };
  }),

  on(report, async (event, { pult, state }: Context<Value>) => {
    const { home, text } = event.data;
    await pult.channels.post({
      key: `report:${event.id}`,
      channel: home,
      text,
      thread: writer(event),
    });
    const launched = await read<Launched>(state, `thread:${event.subject}`);
    if (launched !== undefined)
      await state.set(`thread:${event.subject}`, { ...launched, reported: true });
    return { posted: home };
  }),

  on(remind, async (event, { pult, state }: Context<Value>) => {
    const { home, at, text, channel } = event.data;
    const key = `remind:${event.id}`;
    const reminder: Reminder = { at, channel: channel ?? home, text };
    try {
      await pult.timers.set({ key, at, data: { kind: "remind", channel: reminder.channel, text } });
    } catch (error) {
      // An instant the calendar lacks, February 30th say, is the caller's to fix.
      const tag = (error as { readonly _tag?: unknown })._tag;
      if (tag !== "InvalidInput" && tag !== "Refused") throw error;
      return { set: false, why: (error as Error).message };
    }
    await state.set(`reminder:${key}`, reminder);
    return { set: true };
  }),

  on(finishOnboarding, async (event, { state }: Context<Value>) => {
    await state.set("onboarded", { at: event.time });
    return { done: true };
  }),

  // A worker that ends a run without a report is told to its channel; a channel's thread that ends
  // one is asked for a handoff before its prompt cache expires. A usage limit is the server's.
  on(pult.threads.runEnded({}), async (event, { pult, state }: Context<Value>) => {
    const { threadId, runId, outcome } = event.data;
    const launched = await read<Launched>(state, `thread:${threadId}`);
    if (launched === undefined || outcome === "limited") return;
    if (launched.worker) {
      if (launched.ended === runId) return;
      if (!launched.reported)
        await pult.channels.post({
          key: `ended:${threadId}/${runId}`,
          channel: launched.channel,
          text: `The worker \`${threadId}\`'s run ${ENDED[outcome]}, and it left no report. \`t3_thread_read\` shows what it did.`,
        });
      await state.set(`thread:${threadId}`, { ...launched, reported: false, ended: runId });
      return;
    }
    const current = await read<ChannelThread>(state, `channel:${launched.channel}`);
    if (current?.thread !== threadId || current.asked) return;
    const expires = (await pult.threads.get({ threadId }))?.promptCacheExpiresAt ?? null;
    if (expires === null) return;
    // A cache too short to ask ahead of its expiry gets no handoff: the next fresh thread reads the
    // channel, as for a provider that tells no expiry, rather than a turn spent after every run.
    const at = Date.parse(expires) - HANDOFF_AHEAD_MS;
    if (at <= Date.parse(event.time)) return;
    const data: Due = { kind: "handoff", channel: launched.channel, thread: threadId, expires };
    await pult.timers.set({
      key: `handoff:${threadId}/${expires}`,
      at: new Date(at).toISOString(),
      data,
    });
  }),

  // A thread of this Star that waits on the user is told to its channel, or to `main`, as written
  // for that thread: its own channel's post does not start work in it.
  on(pult.threads.waiting({}), async (event, { pult, state }: Context<Value>) => {
    const { threadId, requestId, kind } = event.data;
    let channel = (await read<Launched>(state, `thread:${threadId}`))?.channel;
    if (channel === undefined) {
      const thread = await pult.threads.get({ threadId });
      const { id } = await pult.star.get();
      if (thread === null || !thread.tags.includes(`pult:child:star:${id}`)) return;
      channel = main;
    }
    await pult.channels.post({
      key: `waiting:${threadId}/${requestId}`,
      channel,
      text: `The thread \`${threadId}\` waits on the user for ${WAITS_FOR[kind]}, and does nothing until it has it.`,
      thread: writer(event),
    });
  }),

  // `event.time` is the timer's own instant, however late it fires.
  on(pult.timers.due({}), async (event, { pult, state }: Context<Value>) => {
    const data = event.data as Due;
    switch (data.kind) {
      case "remind": {
        await pult.channels.post({
          key: `due:${event.id}`,
          channel: data.channel,
          text: `A reminder, due ${event.time}:\n\n${data.text}`,
        });
        await state.delete(`reminder:${event.subject}`);
        return;
      }
      case "handoff": {
        // Asked only while nothing newer happened in the thread: a later run sets a timer of its own.
        // A timer that fires late, after the cache expired, still asks.
        const current = await read<ChannelThread>(state, `channel:${data.channel}`);
        if (current?.thread !== data.thread || current.asked) return;
        const thread = await pult.threads.get({ threadId: data.thread });
        if (thread === null || thread.promptCacheExpiresAt !== data.expires) return;
        // `usable` with no cache known is whether the thread works now.
        if (usable({ ...thread, promptCacheExpiresAt: null }, event.time)) return;
        await pult.threads.send({
          key: `handoff:${event.id}`,
          threadId: data.thread,
          message: `Your prompt cache expires at ${data.expires}. Call \`handoff\` now with what your channel's next fresh thread would need to carry on. Post nothing unless something is due.`,
        });
        await state.set(`channel:${data.channel}`, { ...current, asked: true });
        return;
      }
      default:
        throw new Error(
          `A timer carries a kind this watcher does not set: ${JSON.stringify(data)}.`,
        );
    }
  }),
]);
