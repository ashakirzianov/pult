import { type Context, on, pult, Schema, tool, watcher } from "@pult/watcher";

// Yours to set: the folder the thread runs in, and the model it runs on (`pult.models.list` names them).
const PROJECT = "/Users/me/projects/garden";
const MODEL = { instanceId: "claudeAgent", model: "claude-haiku-5-5" };

/** The one tool the thread gets: its report, beside the day the launch bound. Its name is one for the whole server. */
export const reportBack = tool("report_back", {
  description: "Report what blocks the project today. Call it once, as your last step.",
  input: Schema.Struct({
    summary: Schema.String,
    blocking: Schema.Array(Schema.String),
  }),
  bound: Schema.Struct({ day: Schema.String }),
});

/** One report a day, kept under its day. */
export interface Report {
  readonly summary: string;
  readonly blocking: ReadonlyArray<string>;
  readonly thread: string;
}

export default watcher([
  on(pult.time({ timezone: "Europe/Lisbon", time: "09:00" }), async (event, { pult }) => {
    // `due` is a UTC instant, whose date is Lisbon's at nine.
    const day = event.data.due.slice(0, 10);
    // Once per day: a second delivery of the same event launches nothing.
    await pult.threads.launch({
      key: `report:${day}`,
      path: PROJECT,
      title: `What blocks the garden, ${day}`,
      message: "Read TODO.md and tell what blocks the project today, with report_back.",
      modelSelection: MODEL,
      runtimeMode: "approval-required",
      // None of the server's tools, and report_back bound to today.
      tools: [reportBack.with({ day })],
    });
  }),
  on(reportBack, async (event, { state }: Context<Report>) => {
    const { day, summary, blocking } = event.data;
    await state.set(day, { summary, blocking, thread: event.subject });
    return { stored: day };
  }),
]);
