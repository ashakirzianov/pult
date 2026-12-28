/**
 * The monore extension's part of what a watcher sees: its calls on the tracker's tasks, the tree's
 * files and its own checkouts (design §4, `watcher-checkouts.task`), answered by Pult's plugin
 * through the machine's `monore` login (`../../monore/watcherApi.ts`) until monore has an extension
 * of its own, and its changes landed on `main` under a prefix (design §3). Plain JSON once decoded.
 */
import * as Schema from "effect/Schema";
import * as OpenRpc from "effect/rpc/OpenRpc";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { NotFound, Refused } from "./api.ts";
import { sources } from "./watcher.ts";

const TaskId = Schema.String.check(Schema.isPattern(/^\/.+\.task$/)).annotate({
  description:
    "A task's path from the tree's root, ending in `.task`: `/owner/project/tasks/x.task`.",
});

/** A task's properties, its head's front matter but its title, each a JSON value. */
const Properties = Schema.Record(Schema.String, Schema.Json);

const Comment = Schema.Struct({
  path: Schema.String,
  /** From its file's name, as ISO to the second: `2026-12-04T19:30:24Z`. */
  time: Schema.String,
  author: Schema.String,
  text: Schema.String,
});

export const Task = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  /** The head's body. */
  description: Schema.String,
  properties: Properties,
  /** The newest `comments` asked for, oldest first. */
  comments: Schema.Array(Comment),
}).annotate({ identifier: "Task" });

const TaskRow = Schema.Struct({ id: Schema.String, title: Schema.String, properties: Properties });

const Errors = Schema.Union([NotFound, Refused]);

const CheckoutKey = Schema.NonEmptyString.annotate({
  description: "Once per watcher: the checkout's folder is named from it.",
});

/**
 * One changeset that touched the prefix, in monore's hook shape: `before` its first parent,
 * `after` the changeset, `paths` what it changed under the prefix, each from the tree's root.
 */
export const Changed = Schema.Struct({
  ref: Schema.Literal("main"),
  before: Schema.String,
  after: Schema.String,
  paths: Schema.Array(Schema.String),
  /** The record's one string, `Name <id>`. */
  author: Schema.String,
  message: Schema.String,
});

/** Changes under `under`, a folder from the tree's root (`/owner/repo/tasks/`), on `ref`: `main` alone for now. */
const Under = {
  under: Schema.String.check(Schema.isPattern(/^\//)),
  ref: Schema.optional(Schema.Literal("main")),
};

export const MonoreGroup = RpcGroup.make(
  Rpc.make("tasks.get", {
    payload: {
      id: TaskId,
      comments: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
          description: "How many of the newest comments to read, none where unset.",
        }),
      ),
    },
    success: Task,
    error: Errors,
  }).annotate(OpenRpc.Description, "Read one task, at main's tip."),
  Rpc.make("tasks.list", {
    payload: {
      under: Schema.String.check(Schema.isPattern(/^\//)).annotate({
        description:
          "A folder from the tree's root whose tasks to list, read whole: name a project's tasks folder, `/owner/project/tasks/`.",
      }),
      where: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Union([Schema.String, Schema.Array(Schema.String)]),
        ).annotate({
          description:
            "Properties to match, and-ed: a value matches a property equal to it or a list property holding it, a list of values any of them.",
        }),
      ),
      closed: Schema.optional(
        Schema.Boolean.annotate({
          description: "Done and canceled tasks too; left out where unset.",
        }),
      ),
    },
    success: Schema.Array(TaskRow),
    error: Errors,
  }).annotate(
    OpenRpc.Description,
    "List the tasks under a folder at main's tip, by priority, urgent first and none last, then by id.",
  ),
  Rpc.make("tasks.update", {
    payload: {
      id: TaskId,
      title: Schema.optional(Schema.String),
      description: Schema.optional(
        Schema.String.check(Schema.isMaxLength(1_000)).annotate({
          description: "Replaces the head's body, at most 1,000 characters.",
        }),
      ),
      properties: Schema.optional(
        Schema.Record(
          Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/)),
          Schema.NullOr(Schema.Json),
        ).annotate({
          description:
            "Each written as given, null clearing it; what is left out stays. A status moving to done or canceled stamps `closed-date`; reopening clears it.",
        }),
      ),
      comment: Schema.optional(
        Schema.Struct({
          key: Schema.NonEmptyString.annotate({
            description:
              "Once per watcher: a comment of this key already there is not written again.",
          }),
          text: Schema.NonEmptyString,
        }).annotate({
          description:
            "Written by the watcher's Star, `<username>+<star>`: the person the machine's monore login acts as, and the Star's name in lower case.",
        }),
      ),
    },
    success: Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      properties: Properties,
      /** The comment's path, or null where none was written. */
      comment: Schema.NullOr(Schema.String),
    }),
    error: Errors,
  }).annotate(
    OpenRpc.Description,
    "Change a task and add a comment to it by the watcher's Star, in one changeset landed on main.",
  ),
  Rpc.make("files.read", {
    payload: {
      path: Schema.String.check(Schema.isPattern(/^\//)).annotate({
        description:
          "A file's path from the tree's root; a bundle's path reads its head, `bundle.md`.",
      }),
    },
    success: Schema.Struct({ path: Schema.String, text: Schema.String }),
    error: Errors,
  }).annotate(OpenRpc.Description, "Read a text file at main's tip."),
  Rpc.make("checkouts.create", {
    payload: {
      key: CheckoutKey,
      // No empty, `.` or `..` segment: the folder's name is the prefix's last.
      prefix: Schema.String.check(Schema.isPattern(/^\/((?!\.{1,2}(\/|$))[^/]+(\/|$))*$/)).annotate(
        {
          description:
            "A folder from the tree's root to check out, `/owner/project/code`; never the whole tree.",
        },
      ),
    },
    success: Schema.Struct({
      /** The checkout's root. */
      path: Schema.String,
      /** False where the key's checkout was there already. */
      created: Schema.Boolean,
    }),
    error: Errors,
  }).annotate(
    OpenRpc.Description,
    "Make a fresh checkout of a prefix at main's tip in the worktrees folder and answer its path, once per key: the key asked again answers the same path, `created: false`, and moves nothing in it. It runs no setup, and stays until `checkouts.remove` takes it away.",
  ),
  Rpc.make("checkouts.remove", {
    payload: { key: CheckoutKey },
    success: Schema.Struct({
      /** False where the key has no checkout. */
      removed: Schema.Boolean,
    }),
    error: Errors,
  }).annotate(
    OpenRpc.Description,
    "Remove the checkout `checkouts.create` made for a key. Refused, naming why, while it holds an edit, a commit not landed, a conflict or a write that stopped partway.",
  ),
  Rpc.make("changed", { payload: Under, success: Changed, stream: true }),
);

export type MonoreRpcs = RpcGroup.Rpcs<typeof MonoreGroup>;

export const monore = sources("monore", MonoreGroup);
