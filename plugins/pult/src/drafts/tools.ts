// The draft tools (monore `pult/tasks/thread-drafts.task/design.md`, What agents read): shaped like the
// thread tools, under their access rules. A draft is made in the caller's modes or below them, as a
// launch is (`McpToolAccess.startsThreads`), and changed only by a caller whose modes reach the
// draft's, as a thread is written (`assertTargetWithinLimits`).
import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts/orchestrationV2";
import {
  clampedPositiveInt,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ThreadTag } from "@t3tools/contracts/threadTags";

import {
  DateTime,
  Digest,
  Effect,
  McpInvocationContext,
  McpLinkOrigin,
  McpThreadAccess,
  McpToolAccess,
  Option,
  ProjectService,
  Schema,
  SecureRandom,
  ThreadManagementService,
  Tool,
  Toolkit,
  toolkitRegistration,
} from "../host.ts";
import {
  type DraftChange,
  type DraftRefused,
  type Drafts,
  isStarted,
  type OpenDraft,
  type StartedDraft,
} from "./drafts.ts";

const DraftId = Schema.String.annotate({ description: "A draft's id." });

// Each parameter as `t3_thread_launch` and `t3_thread_list` have it (`apps/server/src/mcp/toolkits/`).
const title = TrimmedNonEmptyString;
const message = Schema.String.check(Schema.isMaxLength(120000)).annotate({
  description: "First prompt. Omit it and `attachments` for idle.",
});
const workspaceStrategy = OrchestrationV2ThreadLaunchWorkspaceStrategy.annotate({
  description:
    "'worktree': new checkout from `baseRef`. Honor a requested base. Otherwise, independent work uses the default branch as `remote/branch` (e.g. `origin/main`) with `startFromOrigin: true`; with no remote, use the local default branch. Required unpublished commits and dependent or stacked work use their local base with `startFromOrigin: false`. A project kept in monore has one line, main, and no branches: pass `baseRef: 'main'` and no `branch`; any other base or a branch is refused, and `startFromOrigin` is ignored. 'existing_worktree': bind `worktreePath`, a project worktree. 'root': project checkout, the default (on a project kept in monore the default is a copy at main), not your worktree. Uncommitted edits are not copied.",
});
const tags = Schema.Array(ThreadTag).annotate({
  description:
    "Tags for the new thread, set as it is created: each matched by exact spelling, at most 64 characters on one line; the user sees them and may remove them.",
});

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

const CreateTool = Tool.make("pult_thread_draft_create", {
  description:
    "Prepare a draft of a new thread in Pult for the user to start: it waits among the user's drafts, and nothing is created until they send it, no thread, no run and no worktree. It takes what `t3_thread_launch` takes: `message` is the draft's text, which the user may edit before sending it as their own. Omit `projectId`, model and modes to inherit yours; modes cannot exceed yours. The user's own new threads are drafts too, and every draft is listed, read, updated and deleted the same way. On error or lost reply, reuse `clientRequestId`.",
  parameters: Schema.Struct({
    title,
    message: Schema.optional(message),
    projectId: Schema.optional(ProjectId),
    workspaceStrategy: Schema.optional(workspaceStrategy),
    tags: Schema.optional(tags),
    modelSelection: Schema.optional(ModelSelection),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  }),
  success: Schema.Struct({ draftId: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Prepare a thread draft")
  .annotate(Tool.Destructive, false);

const ListedDraft = Schema.Struct({
  draftId: Schema.String,
  title: Schema.String,
  projectId: Schema.String,
  tags: Schema.optional(Schema.Array(Schema.String)),
  snoozedUntil: Schema.optional(Schema.NullOr(Schema.String)),
  threadId: Schema.optional(Schema.String),
});

const ListTool = Tool.make("pult_thread_draft_list", {
  description:
    "List drafts of new threads newest first, in one project or with `allProjects`: each row has its `draftId`, title, project, tags and `snoozedUntil`, without its text. Started drafts are listed only with `started: true`, each with the `threadId` it became. Page with `cursor`.",
  parameters: Schema.Struct({
    projectId: Schema.optional(
      ProjectId.annotate({
        description: "Project to use. Default: your thread's project. Required outside a thread.",
      }),
    ),
    allProjects: Schema.optional(Schema.Boolean),
    snoozed: Schema.optional(Schema.Boolean),
    titleContains: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
    limit: Schema.optional(clampedPositiveInt(100)),
    cursor: Schema.optional(NonNegativeInt),
    started: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    drafts: Schema.Array(ListedDraft),
    nextCursor: Schema.NullOr(NonNegativeInt),
    total: NonNegativeInt,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List thread drafts")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ReadTool = Tool.make("pult_thread_draft_read", {
  description:
    "Read a draft by id: everything `pult_thread_draft_create` takes, as it stands now, the user's edits included. A started draft gives its title and the `threadId` it became.",
  parameters: Schema.Struct({ draftId: DraftId }),
  success: Schema.Struct({
    draftId: Schema.String,
    title: Schema.String,
    message: Schema.optional(Schema.String),
    projectId: Schema.optional(Schema.String),
    workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
    tags: Schema.optional(Schema.Array(Schema.String)),
    modelSelection: Schema.optional(ModelSelection),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
    snoozedUntil: Schema.optional(Schema.NullOr(Schema.String)),
    threadId: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a thread draft")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const UpdateTool = Tool.make("pult_thread_draft_update", {
  description:
    "Change a draft not yet started: each field you pass replaces the draft's, `tags` as a whole list. The user may be editing it: the last save wins.",
  parameters: Schema.Struct({
    draftId: DraftId,
    title: Schema.optional(title),
    message: Schema.optional(message),
    workspaceStrategy: Schema.optional(workspaceStrategy),
    tags: Schema.optional(tags),
    modelSelection: Schema.optional(ModelSelection),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
  }),
  success: Schema.Struct({ draftId: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Update a thread draft")
  .annotate(Tool.Destructive, true);

const DeleteTool = Tool.make("pult_thread_draft_delete", {
  description:
    "Delete a draft not yet started: it leaves every page. A started draft is its thread's.",
  parameters: Schema.Struct({ draftId: DraftId }),
  success: Schema.Struct({ draftId: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Delete a thread draft")
  .annotate(Tool.Destructive, true);

const DraftToolkit = Toolkit.make(CreateTool, ListTool, ReadTool, UpdateTool, DeleteTool);

/** How many rows a list gives by default, as `t3_thread_list`. */
const DEFAULT_LIMIT = 10;

const refusal = (error: DraftRefused) =>
  new OrchestratorMcpFailure({
    code: error.reason === "unavailable" ? "orchestration_error" : "invalid_request",
    message: error.message,
  });

/** The tools' registration, to build in the plugin's activation once everything else is up. */
export const make = Effect.fn("PultTools.makeDrafts")(function* (drafts: Drafts) {
  const projects = yield* ProjectService.ProjectService;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;

  const unavailable = () =>
    new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Pult could not read its projects.",
    });

  const requireProject = (projectId: ProjectId) =>
    projects.getShell(projectId).pipe(
      Effect.mapError(unavailable),
      Effect.flatMap((found) =>
        Option.isSome(found)
          ? Effect.void
          : Effect.fail(
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "The project was not found.",
              }),
            ),
      ),
    );

  /** The draft's modes within the caller's, as a thread written by it must be. */
  const assertWithinCaller = (draft: OpenDraft) =>
    Effect.flatMap(McpThreadAccess.loadCaller(), ({ limits }) =>
      McpThreadAccess.assertTargetWithinLimits(limits, {
        id: draft.id as never,
        runtimeMode: draft.runtimeMode,
        interactionMode: draft.interactionMode,
      }).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: error.code,
              message: `The draft "${draft.id}" starts in ${draft.runtimeMode}/${draft.interactionMode}, above this caller's ${limits.runtimeMode}/${limits.interactionMode} limit.`,
            }),
        ),
      ),
    );

  const openDraft = (id: string) =>
    drafts.read(id).pipe(
      Effect.mapError(refusal),
      Effect.filterOrFail(
        (record): record is OpenDraft => !isStarted(record),
        (record) =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `The draft "${id}" was started as thread ${(record as StartedDraft).threadId}: it is its thread's.`,
          }),
      ),
    );

  const create = Effect.fn("PultTools.createDraft")(function* (
    input: typeof CreateTool.parametersSchema.Type,
    modes: McpToolAccess.StartedModes,
  ) {
    const context = yield* McpThreadAccess.loadCaller();
    const projectId = yield* McpThreadAccess.resolveProjectId(context, input.projectId);
    yield* requireProject(projectId);
    // A retry with the same key finds the first draft: its id derives from the caller and the key.
    const id =
      input.clientRequestId === undefined
        ? yield* random.uuidV4()
        : (yield* digest.digestHex(
            Digest.sha256,
            new TextEncoder().encode(
              `${context.scope.requestNamespace}\u0000${input.clientRequestId}`,
            ),
          )).slice(0, 32);
    const created = yield* drafts
      .create({
        id,
        title: input.title,
        projectId,
        message: input.message ?? "",
        workspaceStrategy: input.workspaceStrategy ?? null,
        tags: input.tags ?? [],
        modelSelection: input.modelSelection ?? context.caller?.modelSelection ?? null,
        runtimeMode: modes.runtimeMode,
        interactionMode: modes.interactionMode,
        snoozedUntil: null,
      })
      .pipe(Effect.mapError(refusal));
    return { draftId: created.id };
  });

  const list = Effect.fn("PultTools.listDrafts")(function* (
    input: typeof ListTool.parametersSchema.Type,
  ) {
    const context = yield* McpThreadAccess.loadCaller();
    const projectId =
      input.allProjects === true
        ? null
        : (input.projectId ??
          context.caller?.projectId ??
          (yield* new OrchestratorMcpFailure({
            code: "target_required",
            message:
              "Pass projectId, or allProjects: true for every project. This MCP client is not running inside a T3 thread.",
          })));
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const titleContains = input.titleContains?.toLocaleLowerCase();
    const isSnoozed = (draft: OpenDraft) =>
      draft.snoozedUntil !== null && Date.parse(draft.snoozedUntil) > now;
    const found = (yield* drafts.list.pipe(Effect.mapError(refusal))).filter(
      (draft) =>
        (projectId === null || draft.projectId === projectId) &&
        (titleContains === undefined || draft.title.toLocaleLowerCase().includes(titleContains)) &&
        (isStarted(draft)
          ? input.started === true && input.snoozed !== true
          : input.snoozed === undefined || isSnoozed(draft) === input.snoozed),
    );
    const cursor = input.cursor ?? 0;
    const limit = input.limit ?? DEFAULT_LIMIT;
    return {
      drafts: found.slice(cursor, cursor + limit).map((draft) =>
        isStarted(draft)
          ? {
              draftId: draft.id,
              title: draft.title,
              projectId: draft.projectId,
              threadId: draft.threadId,
            }
          : {
              draftId: draft.id,
              title: draft.title,
              projectId: draft.projectId,
              tags: draft.tags,
              snoozedUntil: draft.snoozedUntil,
            },
      ),
      nextCursor: cursor + limit < found.length ? cursor + limit : null,
      total: found.length,
    };
  });

  const read = (input: typeof ReadTool.parametersSchema.Type) =>
    drafts.read(input.draftId).pipe(
      Effect.mapError(refusal),
      Effect.map((draft) =>
        isStarted(draft)
          ? { draftId: draft.id, title: draft.title, threadId: draft.threadId }
          : {
              draftId: draft.id,
              title: draft.title,
              message: draft.message,
              projectId: draft.projectId,
              ...(draft.workspaceStrategy === null
                ? {}
                : { workspaceStrategy: draft.workspaceStrategy }),
              tags: draft.tags,
              ...(draft.modelSelection === null ? {} : { modelSelection: draft.modelSelection }),
              runtimeMode: draft.runtimeMode,
              interactionMode: draft.interactionMode,
              snoozedUntil: draft.snoozedUntil,
            },
      ),
    );

  const update = Effect.fn("PultTools.updateDraft")(function* (
    input: typeof UpdateTool.parametersSchema.Type,
  ) {
    const { draftId, ...fields } = input;
    // Work a fenced link started changes only what that link started, and a draft holds no link.
    yield* McpLinkOrigin.assertNotLinked(yield* McpThreadAccess.loadCaller(), "change a draft");
    const draft = yield* openDraft(draftId);
    yield* assertWithinCaller(draft);
    // The modes it is changed to, too, are within the caller's.
    yield* assertWithinCaller({
      ...draft,
      runtimeMode: fields.runtimeMode ?? draft.runtimeMode,
      interactionMode: fields.interactionMode ?? draft.interactionMode,
    });
    const change: DraftChange = fields;
    yield* drafts.update(draftId, change).pipe(Effect.mapError(refusal));
    return { draftId };
  });

  const remove = Effect.fn("PultTools.deleteDraft")(function* (
    input: typeof DeleteTool.parametersSchema.Type,
  ) {
    yield* McpLinkOrigin.assertNotLinked(yield* McpThreadAccess.loadCaller(), "delete a draft");
    yield* assertWithinCaller(yield* openDraft(input.draftId));
    yield* drafts.remove(input.draftId).pipe(Effect.mapError(refusal));
    return { draftId: input.draftId };
  });

  return toolkitRegistration(
    DraftToolkit,
    McpToolAccess.toLayer(DraftToolkit, {
      // A draft is no thread, so a linked caller's carries no link: the user sends it as their own.
      pult_thread_draft_create: McpToolAccess.startsThreads((input) => input, create, "stamped"),
      pult_thread_draft_list: McpToolAccess.reads(list),
      pult_thread_draft_read: McpToolAccess.reads(read),
      pult_thread_draft_update: McpToolAccess.writesThreads(() => [], update),
      pult_thread_draft_delete: McpToolAccess.writesThreads(() => [], remove),
    }),
  );
});
