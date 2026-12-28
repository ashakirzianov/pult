import {
  getInitialServerConfig,
  request,
  requestGuarded,
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- the page runs none of upstream's atoms the client guard reads; the server checks the scopes itself.
  RpcPermissionGuard,
  runStreamGuarded,
} from "@t3tools/client-runtime/rpc";
import type {
  GitActionProgressEvent,
  GitRunStackedActionInput,
  VcsPullResult,
  VcsRefreshStatusResponse,
  VcsResolveConflictInput,
  VcsStatusResult,
} from "@t3tools/contracts/git";
import type {
  ReviewDiffFileContentsInput,
  ReviewDiffFileContentsResult,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewResult,
  ReviewLogInput,
  ReviewLogResult,
  ReviewRefsResult,
} from "@t3tools/contracts/review";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { connection } from "../connection/index.ts";
import { whenReady } from "../files/server.ts";

/** The page never asks the server to omit a refreshed status, so an omitted one is a broken server. */
const refreshedStatus = (response: VcsRefreshStatusResponse): VcsStatusResult => {
  if ("omitted" in response)
    throw new Error("vcsRefreshStatus omitted a status the page did not ask it to omit");
  return response;
};

/** The client's guard reads the session's scopes through upstream's atoms, which the page does not run; the server checks them itself. */
const serverChecks = { authorize: () => Effect.void };

/**
 * The server's review calls the changes view uses, on the page's connection
 * to `environmentId`: a project's diff sources with their files, a file's
 * two sides, a checkout's status against its upstream, a
 * pull, a commit or push, and a checkout's history. A call waits for a
 * connecting environment, as the files' do.
 */
export function changesServer(environmentId: string) {
  return {
    /** Whether the server serves `log` and `refs`, the fork's, which a stock server lacks (`pult/decisions`, `capability-gated-rpcs`). */
    hasHistory: async (): Promise<boolean> => {
      await whenReady(environmentId);
      return (await connection.run(environmentId, getInitialServerConfig())).reviewLog === true;
    },
    /** Whether the server serves `vcs.resolveConflict`, the fork's, which a stock server lacks (`pult/decisions`, `capability-gated-rpcs`). */
    canResolveConflicts: async (): Promise<boolean> => {
      await whenReady(environmentId);
      return (
        (await connection.run(environmentId, getInitialServerConfig())).vcsResolveConflict === true
      );
    },
    /** One side of a monore checkout's conflicted paths, taken whole: Keep mine, Take latest. */
    resolveConflict: async (input: VcsResolveConflictInput): Promise<void> => {
      await whenReady(environmentId);
      return connection.run(
        environmentId,
        requestGuarded(WS_METHODS.vcsResolveConflict, input).pipe(
          Effect.provideService(RpcPermissionGuard, serverChecks),
        ),
      );
    },
    /** A page of the checkout's commits, from `refs`. */
    log: async (input: ReviewLogInput): Promise<ReviewLogResult> => {
      await whenReady(environmentId);
      return connection.run(environmentId, request(WS_METHODS.reviewGetLog, input));
    },
    /** The checkout's HEAD and its branches, remote branches and tags. */
    refs: async (cwd: string): Promise<ReviewRefsResult> => {
      await whenReady(environmentId);
      return connection.run(environmentId, request(WS_METHODS.reviewGetRefs, { cwd }));
    },
    diffPreview: async (input: ReviewDiffPreviewInput): Promise<ReviewDiffPreviewResult> => {
      await whenReady(environmentId);
      return connection.run(environmentId, request(WS_METHODS.reviewGetDiffPreview, input));
    },
    diffFileContents: async (
      input: ReviewDiffFileContentsInput,
    ): Promise<ReviewDiffFileContentsResult> => {
      await whenReady(environmentId);
      return connection.run(environmentId, request(WS_METHODS.reviewGetDiffFileContents, input));
    },
    /** The checkout's status, its upstream fetched first while the server's automatic fetch is on. */
    status: async (cwd: string): Promise<VcsStatusResult> => {
      await whenReady(environmentId);
      return refreshedStatus(
        await connection.run(environmentId, request(WS_METHODS.vcsRefreshStatus, { cwd })),
      );
    },
    /** The checkout's status as the server last read it, nothing fetched. */
    localStatus: async (cwd: string): Promise<VcsStatusResult> => {
      await whenReady(environmentId);
      return refreshedStatus(
        await connection.run(
          environmentId,
          request(WS_METHODS.vcsRefreshStatus, { cwd, localOnly: true }),
        ),
      );
    },
    /** A fast-forward pull of the checkout's branch from its upstream; a diverged branch fails. */
    pull: async (cwd: string): Promise<VcsPullResult> => {
      await whenReady(environmentId);
      return connection.run(
        environmentId,
        requestGuarded(WS_METHODS.vcsPull, { cwd }).pipe(
          Effect.provideService(RpcPermissionGuard, serverChecks),
        ),
      );
    },
    /**
     * The server's stacked git action, a stream: its progress events handed
     * to `onEvent` as they come, settling when the server ends the stream.
     * On failure the server sends `action_failed` first, then fails it.
     */
    runStackedAction: async (
      input: GitRunStackedActionInput,
      onEvent: (event: GitActionProgressEvent) => void,
    ): Promise<void> => {
      await whenReady(environmentId);
      return connection.run(
        environmentId,
        runStreamGuarded(WS_METHODS.gitRunStackedAction, input).pipe(
          Stream.runForEach((event) => Effect.sync(() => onEvent(event))),
          Effect.provideService(RpcPermissionGuard, serverChecks),
        ),
      );
    },
  };
}
