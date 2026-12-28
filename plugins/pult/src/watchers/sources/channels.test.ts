import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Exit from "effect/Exit";

import * as Channels from "../../channels/channels.ts";
import * as Conversations from "../../conversation/conversation.ts";
import { Effect, FileSystem, Queue, Schema, Stream } from "../../host.ts";
import type { Star } from "../../stars/stars.ts";
import { CursorLost, type Told } from "../runtime.ts";
import * as ChannelSource from "./channels.ts";

const star: Star = {
  id: "star-1",
  name: "",
  description: "",
  tint: "amber",
  created: "2026-11-01T00:00:00.000Z",
  defaultChannel: "main",
  root: "/nowhere",
  form: "bundle",
  projectId: ProjectId.make("project-1"),
};

const isCursorLost = Schema.is(CursorLost);

/** What a run told: an event's subject, author and text, or `passed <id>`. */
const shown = (told: Told) =>
  "_tag" in told
    ? `passed ${told.id}`
    : `${told.subject} ${(told.data as { author: string }).author}: ${(told.data as { text: string }).text}`;

describe("the channels source", () => {
  it.live(
    "tells every channel's messages after the cursor in name order, those written before it subscribed too, from now with none",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const folder = yield* fs.makeTempDirectoryScoped({ prefix: "pult-channels-source-" });
        const conversations = yield* Conversations.make();
        const channels = yield* Channels.make(folder, conversations);
        const source = yield* ChannelSource.make("pult@env-1", channels, conversations.text);
        /** A subscription's told, as they come; `next(n)` the next `n` of them. */
        const subscribe = Effect.fn(function* (filter: unknown, cursor: string | undefined) {
          const told = yield* Queue.unbounded<string>();
          yield* Effect.forkScoped(
            Stream.runForEach(
              source.subscribe({ star, directory: "/nowhere", filter, cursor }),
              (each) => Queue.offer(told, shown(each)),
            ),
          );
          return (n: number) =>
            Effect.replicateEffect(Queue.take(told), n).pipe(Effect.timeout("5 seconds"));
        });

        // Written while no subscription ran: a fresh one starts past it.
        const before = yield* channels.post("planning", {
          author: "anton",
          text: "Before.",
          thread: { id: "thread-1", environment: "env-2" },
        });
        const fresh = yield* subscribe({}, undefined);
        const planning = yield* subscribe({ channel: "planning" }, undefined);
        // Each tells its start once its watch is up.
        assert.deepStrictEqual(yield* fresh(1), [`passed ${before.message.name}`]);
        assert.deepStrictEqual(yield* planning(1), [`passed ${before.message.name}`]);
        const vega = yield* channels.post("planning", { author: "anton+vega", text: "From Vega." });
        yield* channels.post("other", { author: "anton", text: "Elsewhere." });
        assert.deepStrictEqual(yield* fresh(2), [
          "planning anton+vega: From Vega.",
          "other anton: Elsewhere.",
        ]);
        assert.deepStrictEqual(yield* planning(1), ["planning anton+vega: From Vega."]);

        // After a restart, from the cursor it had: what landed meanwhile, at once.
        const resumed = yield* subscribe({}, before.message.name);
        assert.deepStrictEqual(yield* resumed(2), [
          "planning anton+vega: From Vega.",
          "other anton: Elsewhere.",
        ]);
        const all = yield* subscribe({ channel: "planning" }, "none");
        assert.deepStrictEqual(yield* all(2), [
          "planning anton: Before.",
          "planning anton+vega: From Vega.",
        ]);

        // An event's data: the message's facts and its text without its front matter.
        const one = yield* Stream.runHead(
          source.subscribe({
            star,
            directory: "/nowhere",
            filter: { channel: "planning" },
            cursor: "none",
          }),
        );
        assert.deepStrictEqual(one._tag === "Some" ? one.value : undefined, {
          id: before.message.name,
          source: "pult@env-1",
          type: "pult.channels.posted",
          subject: "planning",
          time: before.message.at,
          data: {
            channel: "planning",
            file: before.message.file,
            author: "anton",
            thread: "thread-1",
            environment: "env-2",
            text: "Before.",
          },
        });
        // A message written before Pult recorded the environment reads as it did, naming none.
        const archive = yield* channels.post("archive", { author: "anton", text: "Now." });
        yield* fs.writeFileString(
          `${archive.channel.messagesFolder}/2026-11-01T000000Z-anton.md`,
          '---\nthread: "thread-0"\n---\n\nOld.\n',
        );
        const old = yield* Stream.runHead(
          source.subscribe({
            star,
            directory: "/nowhere",
            filter: { channel: "archive" },
            cursor: "none",
          }),
        );
        assert.deepInclude(old._tag === "Some" ? old.value : undefined, {
          data: {
            channel: "archive",
            file: `${archive.channel.messagesFolder}/2026-11-01T000000Z-anton.md`,
            author: "anton",
            thread: "thread-0",
            environment: null,
            text: "Old.",
          },
        });
        // Named after the newest even within its second, where `+` would sort it before `.`.
        assert.isTrue(vega.message.name > before.message.name);

        // A cursor that is no message's name cannot be resumed.
        const lost = yield* Stream.runCollect(
          source.subscribe({ star, directory: "/nowhere", filter: {}, cursor: "planning" }),
        ).pipe(Effect.exit);
        assert.isTrue(
          Exit.isFailure(lost) &&
            lost.cause.reasons.some(
              (reason) => reason._tag === "Fail" && isCursorLost(reason.error),
            ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
