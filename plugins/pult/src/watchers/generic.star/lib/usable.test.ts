import { test } from "@pult/watcher";

import { type Thread, usable } from "./usable.ts";

const same = (actual: unknown, expected: unknown) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}.`);
};

const NOW = "2026-12-08T12:00:00.000Z";

const thread = (status: string, promptCacheExpiresAt: string | null): Thread => ({
  id: "thread-1",
  projectId: "project-1",
  worktreePath: null,
  settledAt: null,
  archivedAt: null,
  deletedAt: null,
  title: "main",
  tags: [],
  status,
  createdAt: "2026-12-08T11:00:00.000Z",
  updatedAt: "2026-12-08T11:30:00.000Z",
  promptCacheExpiresAt,
});

test("a thread that works is usable, whatever its cache, unless it was deleted", () => {
  for (const status of ["preparing", "queued", "starting", "running", "waiting"])
    same([status, usable(thread(status, null), NOW)], [status, true]);
  const deleted = { ...thread("running", "2026-12-08T13:00:00.000Z"), deletedAt: NOW };
  same(usable(deleted, NOW), false);
});

test("a thread at rest is usable while its cache is warm, and not once it expired or where none is known", () => {
  same(usable(thread("completed", "2026-12-08T12:00:01.000Z"), NOW), true);
  same(usable(thread("completed", NOW), NOW), false);
  same(usable(thread("idle", "2026-12-08T11:59:59.000Z"), NOW), false);
  same(usable(thread("interrupted", null), NOW), false);
});
