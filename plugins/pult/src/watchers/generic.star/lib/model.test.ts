import { test } from "@pult/watcher";

import { pick } from "./model.ts";

const same = (actual: unknown, expected: unknown) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}.`);
};

const PROVIDERS = [
  {
    instanceId: "codex",
    driver: "codex",
    displayName: null,
    models: [{ id: "gpt-5.5", name: "GPT-5.5" }],
  },
  {
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    displayName: null,
    models: [
      { id: "claude-opus-5-5", name: "Opus 5.5" },
      { id: "claude-haiku-5-5", name: "Haiku 5.5" },
    ],
  },
];

const account = (provider: string, usedPercent: number, hub: string | null = null) => ({
  provider,
  displayName: null,
  email: null,
  plan: null,
  hub,
  checkedAt: "2026-12-08T12:00:00.000Z",
  windows: [
    {
      id: "week",
      kind: "weekly",
      label: "Week",
      lengthMins: 10080,
      usedPercent,
      resetsAt: null,
      evenPercent: null,
      warning: usedPercent > 95,
    },
  ],
});

const limits = (...accounts: ReadonlyArray<ReturnType<typeof account>>) => ({
  now: "2026-12-08T12:00:00.000Z",
  accounts,
  notices: [],
});

const HAIKU = { instanceId: "claudeAgent", model: "claude-haiku-5-5" };
const OPUS = {
  instanceId: "claudeAgent",
  model: "claude-opus-5-5",
  options: [{ id: "effort", value: "high" }],
};

test("takes the first preferred model a provider here runs, its options kept", () => {
  same(pick([{ instanceId: "cursor", model: "auto" }, OPUS, HAIKU], PROVIDERS, limits()), OPUS);
  same(
    pick([{ instanceId: "claudeAgent", model: "claude-sonnet-4" }, HAIKU], PROVIDERS, limits()),
    HAIKU,
  );
});

test("passes over a provider at its limit, and only the server's own accounts count", () => {
  same(pick([OPUS], PROVIDERS, limits(account("claudeAgent", 100))), {
    instanceId: "codex",
    model: "gpt-5.5",
  });
  same(pick([OPUS], PROVIDERS, limits(account("claudeAgent", 99))), OPUS);
  same(pick([OPUS], PROVIDERS, limits(account("claudeAgent", 100, "Team hub"))), OPUS);
});

test("with no preference that fits, takes the first model of the first provider not at its limit", () => {
  same(pick([], PROVIDERS, limits()), { instanceId: "codex", model: "gpt-5.5" });
  same(pick([], PROVIDERS, limits(account("codex", 100))), {
    instanceId: "claudeAgent",
    model: "claude-opus-5-5",
  });
});

test("throws where no provider is left", () => {
  for (const [providers, said] of [
    [[], "none is enabled and available"],
    [PROVIDERS, "each one has no model or is at its usage limit"],
  ] as const) {
    let thrown = "";
    try {
      pick([HAIKU], providers, limits(account("codex", 100), account("claudeAgent", 100)));
    } catch (error) {
      thrown = String(error);
    }
    same(thrown, `Error: No provider here can run a thread: ${said}.`);
  }
});
