import { deliver, fake, test } from "@pult/watcher";

import reflection, { type Last, post, TOOLS, weekly } from "./main.ts";

const same = (actual: unknown, expected: unknown) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}.`);
};

const NOW = "2026-12-11T16:00:00.000Z";
const FOLDER = "/home/me/.pult/lyra.star";

/** A context whose server runs one provider, `driver`, with one model and no limit reached. */
const context = (driver: string, state: Record<string, Last> = {}) =>
  fake<Last>({
    pult: {
      "star.get": () => ({ id: "star-1", name: "Lyra", folder: FOLDER }),
      "models.list": () => [
        { instanceId: driver, driver, displayName: null, models: [{ id: "m-1", name: "M 1" }] },
      ],
      "limits.get": () => ({ now: NOW, accounts: [], notices: [] }),
      "threads.launch": () => ({ threadId: "thread-1", resumed: false }),
      "channels.post": () => ({ file: "2026-12-11T16-05-00Z-me+lyra.md" }),
    },
    state,
  });

const launches = (calls: ReadonlyArray<{ readonly call: string; readonly input: unknown }>) =>
  calls.filter((each) => each.call === "pult.threads.launch").map((each) => each.input);

test("the weekly rule launches a thread in roles/reflection for the time since the Star's creation, and keeps its instant", async () => {
  const fakes = context("claudeAgent");
  await deliver(reflection, weekly, { due: NOW }, fakes, { time: NOW });
  const [launch, ...more] = launches(fakes.calls) as Array<{ title: string }>;
  // The date in this Star's timezone, which onboarding sets.
  if (!/^Reflection, \d{4}-\d{2}-\d{2}$/u.test(launch?.title ?? ""))
    throw new Error(`Its title is ${launch?.title}.`);
  same(more, []);
  same(
    { ...launch, title: undefined },
    {
      key: `reflection:${NOW}`,
      path: `${FOLDER}/roles/reflection`,
      message: `Read \`${FOLDER}/roles/AGENTS.md\` and \`${FOLDER}/roles/reflection/AGENTS.md\` first: they are your instructions.\n\nReflect on the time from this Star's creation to ${NOW}.`,
      modelSelection: { instanceId: "claudeAgent", model: "m-1" },
      runtimeMode: "full-access",
      tools: [{ name: "post", bound: { home: "main" } }, ...TOOLS],
    },
  );
  same(fakes.stored, { last: { time: NOW } });
});

test("the next reflection starts where the last ended, on another provider, and refuses an earlier one after it", async () => {
  const BEFORE = "2026-12-04T16:00:00.000Z";
  const fakes = context("codex", { last: { time: BEFORE } });
  await deliver(reflection, weekly, { due: NOW }, fakes, { time: NOW });
  const late = await deliver(reflection, weekly, { due: BEFORE }, fakes, { time: BEFORE }).then(
    () => "launched",
    (error: Error) => error.message,
  );
  same(
    late,
    `This reflection, due ${BEFORE}, comes after a later one, due ${NOW}: it would reflect backwards.`,
  );
  same(
    launches(fakes.calls).map((input) => (input as { message: string }).message),
    [
      `Read \`${FOLDER}/roles/AGENTS.md\` and \`${FOLDER}/roles/reflection/AGENTS.md\` first: they are your instructions.\n\nReflect on the time from ${BEFORE} to ${NOW}.`,
    ],
  );
  same(fakes.stored, { last: { time: NOW } });
});

test("post writes to the bound channel, or the one given, as the calling thread", async () => {
  const fakes = context("claudeAgent");
  const caller = { source: "pult@env-1", subject: "thread-1" };
  const first = await deliver(reflection, post, { text: "The gist.", home: "main" }, fakes, {
    ...caller,
    id: "call-1",
  });
  await deliver(reflection, post, { text: "For ops.", channel: "ops", home: "main" }, fakes, {
    ...caller,
    id: "call-2",
  });
  same(first, { channel: "main", file: "2026-12-11T16-05-00Z-me+lyra.md" });
  same(
    fakes.calls.filter((each) => each.call === "pult.channels.post").map((each) => each.input),
    [
      {
        key: "reply:call-1",
        channel: "main",
        text: "The gist.",
        thread: { id: "thread-1", environment: "env-1" },
      },
      {
        key: "reply:call-2",
        channel: "ops",
        text: "For ops.",
        thread: { id: "thread-1", environment: "env-1" },
      },
    ],
  );
});
