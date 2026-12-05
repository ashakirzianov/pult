import { deliver, fake, pult, test } from "@pult/watcher";

import reporter, { reportBack, type Report } from "./main.ts";

const same = (actual: unknown, expected: unknown) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}.`);
};

test("at nine it launches one thread with report_back alone", async () => {
  const context = fake({
    pult: { "threads.launch": () => ({ threadId: "thread-1", resumed: false }) },
  });
  await deliver(
    reporter,
    pult.time({ timezone: "Europe/Lisbon", time: "09:00" }),
    { due: "2026-12-05T09:00:00.000Z" },
    context,
  );
  same(context.calls.length, 1);
  const launch = context.calls[0]!;
  same(launch.call, "pult.threads.launch");
  const input = launch.input as { key: string; tools: unknown };
  same(input.key, "report:2026-12-05");
  same(input.tools, [{ name: "report_back", bound: { day: "2026-12-05" } }]);
});

test("a report is kept under its day, and answered", async () => {
  const context = fake<Report>();
  const result = await deliver(
    reporter,
    reportBack,
    { summary: "One review waits.", blocking: ["review of the beds"], day: "2026-12-05" },
    context,
    { subject: "thread-1" },
  );
  same(result, { stored: "2026-12-05" });
  same(context.stored, {
    "2026-12-05": {
      summary: "One review waits.",
      blocking: ["review of the beds"],
      thread: "thread-1",
    },
  });
});
