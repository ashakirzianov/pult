/**
 * The `pult` group's calls (design §4), answered against the server through the extension contract,
 * as the watcher's Star: a key is the watcher's own, mapped onto the contract's, a launched thread
 * carries the Star's tag, and a message reaches the model as written, the watcher's name in its
 * header's caption alone, which the page draws.
 */
import { ModelSelection } from "@t3tools/contracts/modelSelection";

import type { PostToChannel } from "../channels/tools.ts";
import { starAuthor } from "../conversation/conversation.ts";
import type { ExtensionHost, HostCallError } from "../extension.ts";
import {
  Digest,
  Effect,
  FileSystem,
  launchedThreadId,
  Path,
  type Rpc,
  Schema,
  Semaphore,
} from "../host.ts";
import type { ReadLimits } from "../limits/usageLimitsTool.ts";
import { childTag } from "../stars/channels.ts";
import { caption } from "../stars/deliver.ts";
import { starName } from "../stars/record.ts";
import type { Handlers } from "./derive/api.ts";
import { NotFound, Refused } from "./package/api.ts";
import type { PultRpcs } from "./package/pult.ts";
import type { Caller } from "./runtime.ts";
import type { ThreadToolsApi } from "./threadTools.ts";

type Input<Tag extends PultRpcs["_tag"]> = Rpc.Payload<Rpc.ExtractTag<PultRpcs, Tag>>;

/** `threads.read`'s count where a watcher names none. */
const READ_LIMIT = 20;

const isRefused = Schema.is(Refused);
const decodeModel = Schema.decodeUnknownEffect(ModelSelection);
const KeysJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const parseKeys = Schema.decodeEffect(KeysJson);
const printKeys = Schema.encodeEffect(KeysJson);

/** Any failure but a refusal of the call's own, refused with its message. */
const refused =
  (call: string) =>
  (error: Refused | { readonly message: string }): Refused =>
    isRefused(error) ? error : new Refused({ call: `pult.${call}`, message: error.message });

/** The pult group's handlers for one handler's run, by the watcher that makes the calls. */
export const make = Effect.fn("Watchers.pultApi")(function* (
  host: ExtensionHost,
  readLimits: ReadLimits,
  threadTools: ThreadToolsApi,
  /** A post to a channel, and the username its Star's author is spelt from. */
  channels: {
    readonly post: PostToChannel;
    readonly username: Effect.Effect<string, { readonly message: string }>;
  },
  /** Sets a timer of the watcher whose folder is the first argument (`./sources/timers.ts`). */
  setTimer: (
    directory: string,
    input: Input<"timers.set">,
  ) => Effect.Effect<void, { readonly message: string }>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Effect.context<Digest.Digest>();
  /** Held by a project's creation, so two at once never lose each other's key. */
  const creating = yield* Semaphore.make(1);

  /** A call on a thread: `NotFound` for an id of none. */
  const onThread = Effect.fn("Watchers.pultApi.onThread")(function* <A>(
    call: string,
    threadId: string,
    act: Effect.Effect<A, HostCallError>,
  ) {
    const thread = yield* host.threads.get(threadId).pipe(Effect.mapError(refused(call)));
    if (thread === null)
      return yield* new NotFound({
        call: `pult.${call}`,
        message: `There is no thread ${threadId}.`,
      });
    return yield* act.pipe(Effect.mapError(refused(call)));
  });

  return (caller: Caller): Handlers<PultRpcs> => {
    /** The contract's key: the watcher's own, so two watchers' keys never meet. */
    const scoped = (key: string) => `watcher:${caller.star.id}/${caller.watcher}:${key}`;
    const name = starName(caller.star);
    // No line: the model reads the watcher's message as written (`message-header`).
    const header = { caption: caption("From", name, null, `watcher ${caller.watcher}`) };

    // A project's key is kept beside the watcher's files, written before the project is made, so a
    // run stopped between the two finds, on its retry, the project its key names by its folder.
    const keysFile = path.join(caller.directory, "project-keys.json");
    const readKeys = Effect.fn("Watchers.pultApi.readKeys")(function* () {
      if (!(yield* fs.exists(keysFile))) return {};
      return yield* parseKeys(yield* fs.readFileString(keysFile));
    });
    const writeKeys = Effect.fn("Watchers.pultApi.writeKeys")(function* (
      keys: Record<string, string>,
    ) {
      yield* fs.makeDirectory(caller.directory, { recursive: true });
      yield* fs.writeFileString(`${keysFile}.tmp`, yield* printKeys(keys));
      yield* fs.rename(`${keysFile}.tmp`, keysFile);
    });

    return {
      "star.get": () => Effect.succeed({ id: caller.star.id, name, folder: caller.star.root }),
      "threads.launch": Effect.fn("pult.threads.launch")(
        function* (input: Input<"threads.launch">) {
          const reserved = (input.tags ?? []).find((tag) => tag.startsWith("pult:"));
          if (reserved !== undefined)
            return yield* new Refused({
              call: "pult.threads.launch",
              message: `The tag ${reserved} is Pult's own.`,
            });
          const modelSelection = yield* decodeModel(input.modelSelection);
          // The thread's list is kept before its launch, so its first turn lists only it.
          const threadId = yield* launchedThreadId(host.name, scoped(input.key)).pipe(
            Effect.provide(digest),
          );
          yield* threadTools
            .bind(caller, threadId, input.tools)
            .pipe(
              Effect.mapError((message) => new Refused({ call: "pult.threads.launch", message })),
            );
          const launched = yield* host.threads.launch({
            key: scoped(input.key),
            path: input.path,
            title: input.title,
            ...(input.message === undefined ? {} : { message: input.message }),
            modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode ?? "default",
            tags: [...new Set([childTag(caller.star.id), ...(input.tags ?? [])])],
            header,
          });
          // A launch that failed leaves its list pending, for the next launch of the key to replace.
          yield* threadTools
            .launched(threadId)
            .pipe(
              Effect.mapError((message) => new Refused({ call: "pult.threads.launch", message })),
            );
          return launched;
        },
        Effect.mapError(refused("threads.launch")),
      ),
      "threads.send": (input) =>
        onThread(
          "threads.send",
          input.threadId,
          host.threads.send({
            threadId: input.threadId,
            key: scoped(input.key),
            text: input.message,
            header,
          }),
        ),
      "threads.get": (input) =>
        host.threads.get(input.threadId).pipe(Effect.mapError(refused("threads.get"))),
      "threads.list": (input) =>
        host.threads
          .list({
            ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
            ...(input.tag === undefined ? {} : { tag: input.tag }),
          })
          .pipe(Effect.mapError(refused("threads.list"))),
      "threads.read": (input) =>
        onThread(
          "threads.read",
          input.threadId,
          host.threads.read({ threadId: input.threadId, limit: input.limit ?? READ_LIMIT }),
        ),
      "threads.update": (input) =>
        onThread(
          "threads.update",
          input.threadId,
          host.threads.update(
            input.action === "rename"
              ? { threadId: input.threadId, title: input.title }
              : { threadId: input.threadId, tag: input.tag, tagged: input.tagged },
          ),
        ),
      "threads.settle": (input) =>
        onThread("threads.settle", input.threadId, host.threads.settle(input.threadId)),
      "threads.archive": (input) =>
        onThread("threads.archive", input.threadId, host.threads.archive(input.threadId)),
      "threads.interrupt": (input) =>
        onThread("threads.interrupt", input.threadId, host.threads.interrupt(input.threadId)),
      "projects.list": () => host.projects.list().pipe(Effect.mapError(refused("projects.list"))),
      "projects.create": Effect.fn("pult.projects.create")(
        function* (input: Input<"projects.create">) {
          const call = "pult.projects.create";
          if (!path.isAbsolute(input.workspaceRoot))
            return yield* new Refused({
              call,
              message: `The folder ${input.workspaceRoot} is not absolute.`,
            });
          const root = path.resolve(input.workspaceRoot);
          const keys = yield* readKeys();
          const named = keys[input.key];
          if (named !== undefined && named !== root)
            return yield* new Refused({
              call,
              message: `The key ${input.key} created the project of ${named}, a folder of its own.`,
            });
          const there = (yield* host.projects.list()).find(
            (project) => path.resolve(project.workspaceRoot) === root,
          );
          if (there !== undefined) {
            if (named === root) return there;
            return yield* new Refused({ call, message: `A project of ${root} is there already.` });
          }
          if (named === undefined) yield* writeKeys({ ...keys, [input.key]: root });
          return yield* host.projects.create({ title: input.title, workspaceRoot: root });
        },
        Effect.mapError(refused("projects.create")),
        creating.withPermits(1),
      ),
      "models.list": () => host.models.list().pipe(Effect.mapError(refused("models.list"))),
      "limits.get": () => readLimits().pipe(Effect.mapError(refused("limits.get"))),
      "channels.post": Effect.fn("pult.channels.post")(
        function* (input: Input<"channels.post">) {
          if (input.text.trim() === "")
            return yield* new Refused({ call: "pult.channels.post", message: "`text` is blank." });
          const author = starAuthor(yield* channels.username, caller.star.name);
          if (author === undefined)
            return yield* new Refused({
              call: "pult.channels.post",
              message: `The Star's name cannot be spelt in a message's author: "${caller.star.name}".`,
            });
          const { message } = yield* channels.post(input.channel, {
            author,
            text: input.text,
            key: scoped(input.key),
            thread: input.thread,
          });
          return { file: message.file };
        },
        Effect.mapError(refused("channels.post")),
      ),
      // Kept in the watcher's own folder, so its keys are its own.
      "timers.set": (input) =>
        caller.sources.has("pult.timers.due")
          ? setTimer(caller.directory, input).pipe(Effect.mapError(refused("timers.set")))
          : Effect.fail(
              new Refused({
                call: "pult.timers.set",
                message:
                  "The watcher has no handler on pult.timers.due, which alone tells it its timers: this one would never be told.",
              }),
            ),
      "events.redeliver": (input) => caller.redeliver(input.failure),
    };
  };
});
