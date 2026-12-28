// The watcher tools for threads (design §8): `pult_watcher_guide`, how to write a watcher with a worked
// example and the reference derived from the groups a watcher gets; `pult_watcher_check`, a watcher's
// typecheck and tests in a child process (`./check.ts`); `pult_watcher_list`, read-only, what the
// runtime runs. Declared through the server's `McpToolAccess`, as the plugin's other tools are.
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";

import {
  Effect,
  FileSystem,
  McpInvocationContext,
  McpLinkOrigin,
  McpSchema,
  McpThreadAccess,
  McpToolAccess,
  Path,
  ProcessRunner,
  Schema,
  ThreadManagementService,
  Tool,
  Toolkit,
  toolkitRegistration,
} from "../host.ts";
import { starName } from "../stars/record.ts";
import { check, Checked } from "./check.ts";
import { LAST_FAILURES, type Runtime } from "./runtime.ts";
import * as Toolchain from "./toolchain.ts";
import { filesOf } from "./versions.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

const GuideTool = Tool.make("pult_watcher_guide", {
  description:
    "How to write a watcher, a Star's TypeScript handlers of events that Pult runs, with a worked example and a reference of every call and event a watcher can use.",
  parameters: Tool.EmptyParams,
  success: Schema.Struct({ guide: Schema.String.annotate({ description: "Markdown." }) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "How to write a watcher")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const CheckTool = Tool.make("pult_watcher_check", {
  description:
    "Checks the watcher in a folder without loading it, with the `lib/` beside the folder as its Star's: the typecheck the runtime applies at load, then the tests in the watcher's and `lib/`'s `*.test.ts` files, run in a child process.",
  parameters: Schema.Struct({
    path: Schema.String.annotate({
      description: "The absolute path of the folder holding the watcher's `main.ts`.",
    }),
  }),
  success: Checked,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Check a watcher")
  // Its tests run with this server's rights.
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const Failure = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  time: Schema.String,
  data: Schema.Unknown,
});

const ListTool = Tool.make("pult_watcher_list", {
  description:
    "The watchers of this server's Stars, each with its Star, whether it is on, the version running, why its newest files did not load, its last failures, and the paths of its files.",
  parameters: Tool.EmptyParams,
  success: Schema.Struct({
    watchersOff: Schema.Boolean.annotate({
      description: "A `watchers-off` file switches off every watcher of this server.",
    }),
    watchers: Schema.Array(
      Schema.Struct({
        star: Schema.Struct({ id: Schema.String, name: Schema.String }),
        name: Schema.String,
        on: Schema.Boolean.annotate({
          description:
            "Its `bundle.md` does not say `enabled: false`, and no `watchers-off` holds it.",
        }),
        running: Schema.NullOr(Schema.String).annotate({
          description: "The version running, the hash of its files; null where none is.",
        }),
        refused: Schema.NullOr(
          Schema.Struct({ version: Schema.String, error: Schema.String }),
        ).annotate({
          description:
            "Its newest files' version, which did not load, and why; null where they loaded or were not tried.",
        }),
        failures: Schema.Array(Failure).annotate({
          description: `Its last ${LAST_FAILURES} failure events, oldest first: a handler's, a failed load or a missed cursor.`,
        }),
        folder: Schema.String,
        state: Schema.String,
        record: Schema.String,
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List the watchers")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WatcherToolkit = Toolkit.make(GuideTool, CheckTool, ListTool);

const failed = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The guide: `guide/authoring.md`, then each worked example's files, then the groups' references. */
const guide = Effect.fn("Watchers.guide")(function* (references: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { guide: folder } = yield* Toolchain.locate();
  const parts = [yield* fs.readFileString(path.join(folder, "authoring.md"))];
  const examples = (yield* fs.readDirectory(folder))
    .filter((name) => name.endsWith(".watcher"))
    .sort();
  for (const example of examples) {
    const root = path.join(folder, example);
    const head = yield* fs.readFileString(path.join(root, "bundle.md"));
    parts.push(
      `## The worked example: \`${example}/\``,
      `\`${example}/bundle.md\`:\n\n\`\`\`md\n${head.trimEnd()}\n\`\`\``,
      // The watcher before its tests.
      ...(yield* filesOf(root))
        .toSorted(
          (left, right) => Number(left.path !== "main.ts") - Number(right.path !== "main.ts"),
        )
        .map((file) => `\`${example}/${file.path}\`:\n\n\`\`\`ts\n${file.text.trimEnd()}\n\`\`\``),
    );
  }
  parts.push(
    "# Reference",
    "Every call and event a watcher can use, derived from the Pult and monore extensions' declarations: a call's input and result, the errors it throws, and an event's filter and `data`.",
    ...references,
  );
  return { guide: `${parts.map((part) => part.trimEnd()).join("\n\n")}\n` };
});

const list = Effect.fn("Watchers.listTool")(function* (runtime: Runtime) {
  yield* McpLinkOrigin.assertNotLinked(yield* McpThreadAccess.loadCaller(), "list the watchers");
  const { off, watchers } = yield* runtime.list;
  return {
    watchersOff: off,
    watchers: watchers.map((watcher) => ({
      star: { id: watcher.star.id, name: starName(watcher.star) },
      name: watcher.name,
      on: watcher.enabled && !off,
      running: watcher.running,
      refused: watcher.refused,
      failures: watcher.failures.map(({ id, type, time, data }) => ({ id, type, time, data })),
      folder: watcher.folder,
      state: watcher.state,
      record: watcher.record,
    })),
  };
});

/**
 * The tools' registration, to build in the plugin's activation once everything else is up;
 * `references` are `./derive/reference.ts`'s of each group a watcher gets.
 */
export const make = (
  runtime: Runtime,
  references: ReadonlyArray<string>,
  runner: ProcessRunner.ProcessRunner["Service"],
) =>
  Effect.map(Effect.context<FileSystem.FileSystem | Path.Path>(), (services) =>
    toolkitRegistration(
      WatcherToolkit,
      McpToolAccess.toLayer(WatcherToolkit, {
        pult_watcher_guide: McpToolAccess.readsAsCaller(() =>
          guide(references).pipe(
            Effect.mapError((error) => failed(`The guide could not be read: ${messageOf(error)}`)),
            Effect.provide(services),
          ),
        ),
        // A watcher's tests run with this server's rights, as its handlers do.
        pult_watcher_check: McpToolAccess.writesOwnerWork("run a watcher's tests", ({ path }) =>
          check(path).pipe(
            Effect.scoped,
            Effect.mapError((error) =>
              error._tag === "CheckRefused"
                ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.message })
                : failed(`The check could not run: ${messageOf(error)}`),
            ),
            Effect.provideService(ProcessRunner.ProcessRunner, runner),
            Effect.provide(services),
          ),
        ),
        pult_watcher_list: McpToolAccess.readsAsCaller(() => list(runtime)),
      }),
    ),
  );
