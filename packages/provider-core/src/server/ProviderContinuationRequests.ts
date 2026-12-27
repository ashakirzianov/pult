import {
  type OrchestrationV2Notification,
  MessageId,
  ProviderDriverKind,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { Quiescence } from "@t3tools/shared/Quiescence";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

export interface ProviderContinuationRequest {
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly driver: ProviderDriverKind;
  readonly detail: string | null;
  readonly notification?: OrchestrationV2Notification;
  readonly delegatedCompletion?: {
    readonly parentRunId: RunId;
    readonly generation: number;
    readonly messageId: MessageId;
  };
  /** Optional backoff before dispatching a retried delegated completion wake. */
  readonly delayMs?: number;
  /** adapter_buffered (default) ingests existing CLI output; message_text delivers app-owned wake text. */
  readonly delivery?: "adapter_buffered" | "message_text";
  readonly messageId?: MessageId;
  readonly dispatchIfCurrent?: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly clearIfCurrent?: () => Effect.Effect<void>;
  /** Called when the run this request dispatched ends without starting, such as a cancelled queued run. */
  readonly onRunEndedWithoutStarting?: () => Effect.Effect<void>;
}

export interface TrackedProviderContinuationRequest {
  readonly request: ProviderContinuationRequest;
  readonly release: () => void;
  /** Pult: to call once the request's run is committed or it ends without one, for `wakes`. */
  readonly handled: () => void;
}

/** The default drops requests; share the live layer with the worker that drains them. */
export class ProviderContinuationRequests extends Context.Reference<{
  readonly offer: (request: ProviderContinuationRequest) => Effect.Effect<void>;
  readonly take: Effect.Effect<ProviderContinuationRequest>;
  readonly takeTracked?: Effect.Effect<TrackedProviderContinuationRequest>;
  /**
   * Pult: `queued` awaits the handling of a wake the provider offered for the thread, undefined when
   * none is left. `offered` counts every thread's wakes, so a reader sees one that came and went.
   */
  readonly wakes?: (threadId: ThreadId) => {
    readonly offered: number;
    readonly queued: Effect.Effect<void> | undefined;
  };
}>("@t3tools/provider-core/server/ProviderContinuationRequests", {
  defaultValue: () => ({ offer: () => Effect.void, take: Effect.never }),
}) {}

export const layer = Layer.effect(
  ProviderContinuationRequests,
  Effect.gen(function* () {
    const quiescence = yield* Quiescence;
    const queue = yield* Queue.unbounded<TrackedProviderContinuationRequest>();
    const takeTracked = Queue.take(queue);
    const wakes = new Map<Deferred.Deferred<void>, ThreadId>();
    let offered = 0;
    return {
      offer: Effect.fn("ProviderContinuationRequests.offer")(function (
        request: ProviderContinuationRequest,
      ) {
        return Effect.suspend(() => {
          const release = quiescence.enqueue();
          const wake = Deferred.makeUnsafe<void>();
          // Pult: a delegated completion already holds its task open in the projection.
          if (request.delegatedCompletion === undefined) {
            wakes.set(wake, request.threadId);
            offered += 1;
          }
          const handled = () => {
            wakes.delete(wake);
            Deferred.doneUnsafe(wake, Effect.void);
          };
          return Queue.offer(queue, { request, release, handled }).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                release();
                handled();
              }),
            ),
            Effect.asVoid,
          );
        });
      }),
      take: Effect.map(takeTracked, ({ request, release, handled }) => {
        release();
        handled();
        return request;
      }),
      takeTracked,
      wakes: (threadId) => {
        const wake = [...wakes].find(([, wakeThreadId]) => wakeThreadId === threadId);
        return { offered, queued: wake && Deferred.await(wake[0]) };
      },
    };
  }),
);
