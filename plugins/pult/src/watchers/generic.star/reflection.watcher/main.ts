import { type Context, on, pult, Schema, tool, watcher } from "@pult/watcher";

import { model } from "../lib/model.ts";
import { main, timezone } from "../lib/settings.ts";

/** When the Star reflects: each week on these days, at this time of day in `timezone`. */
const DAYS = ["fri"] as const;
const TIME = "16:00";

/**
 * The server's tools the reflection's thread gets beside `post`; it has its harness's own (shell,
 * edits) anyway. Edit the list as you learn what a reflection needs.
 */
export const TOOLS = [
  // Asking the user, and the thread's own asks: listing and settling them.
  "pult_ask",
  "pult_ask_list",
  "pult_ask_settle",
  // This Star's threads. Each role's folder is a project of its own, whose id `t3_project_list`
  // gives by its folder; `t3_thread_list` lists the thread's own project's threads unless given one.
  "t3_project_list",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_search",
  // The watchers: their records and failures, the check before a change to one, the guide.
  "pult_watcher_list",
  "pult_watcher_check",
  "pult_watcher_guide",
  // The usage limits.
  "pult_usage_limits",
];

/**
 * The providers, by driver, seen to load `roles/AGENTS.md` above the role's folder by themselves.
 * A launch on any other names both files in its message for the thread to read.
 */
const LOADS_PARENT_FILES = new Set(["claudeAgent"]);

/**
 * The thread's reply: a message in the channel the launch binds, `post.with({ home: main })`, written
 * as the thread that called it. The channel watcher declares the same tool, and a tool's name is one
 * for the whole server: edit the channel watcher's `post` the same way, word for word, or one of the
 * two watchers has every launch refused.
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

/** The rule a reflection starts on. */
export const weekly = pult.time({ timezone, days: [...DAYS], time: TIME });

/** The state, under `last`: the instant the last reflection was launched for. */
export interface Last {
  readonly time: string;
}

/** An instant's date in `timezone`, `2026-12-11`. */
const dateOf = (instant: string) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(instant));

// Two minutes: the model's pick may wait on the usage limits' refresh, up to 30 seconds.
export default watcher({ deadline: "2 minutes" }, [
  on(weekly, async (event, { pult, state }: Context<Last>) => {
    const last = await state.get("last");
    if (last !== undefined && last.time > event.time)
      throw new Error(
        `This reflection, due ${event.time}, comes after a later one, due ${last.time}: it would reflect backwards.`,
      );
    const star = await pult.star.get();
    const role = `${star.folder}/roles/reflection`;
    const modelSelection = await model(pult, { for: "reflection" });
    const provider = (await pult.models.list()).find(
      (each) => each.instanceId === modelSelection.instanceId,
    );
    const read =
      provider !== undefined && LOADS_PARENT_FILES.has(provider.driver)
        ? ""
        : `Read \`${star.folder}/roles/AGENTS.md\` and \`${role}/AGENTS.md\` first: they are your instructions.\n\n`;
    const since = last === undefined ? "this Star's creation" : last.time;
    await pult.threads.launch({
      key: `reflection:${event.time}`,
      path: role,
      title: `Reflection, ${dateOf(event.time)}`,
      message: `${read}Reflect on the time from ${since} to ${event.time}.`,
      modelSelection,
      // It changes files across the Star's folder, outside its own role's, and checks a watcher
      // with `pult_watcher_check`, which answers only a thread of the broadest access.
      runtimeMode: "full-access",
      tools: [post.with({ home: main }), ...TOOLS],
    });
    await state.set("last", { time: event.time });
  }),
  on(post, async (event, { pult }) => {
    const { text, channel, home } = event.data;
    if (!event.source.startsWith("pult@"))
      throw new Error(`A tool's call names its environment as pult@<id>, not ${event.source}.`);
    const to = channel ?? home;
    const { file } = await pult.channels.post({
      key: `reply:${event.id}`,
      channel: to,
      text,
      thread: { id: event.subject, environment: event.source.slice("pult@".length) },
    });
    return { channel: to, file };
  }),
]);
