// The Stars as the asks reach them (`asks/asks.ts`, `AskStars`): two features of one plugin, so a
// port rather than a contract call; when the Stars' core moves onto the contract, only this does.
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { inlineCodeFilePathCandidate } from "@t3tools/shared/markdownLinks";

import type { AskStars } from "../asks/asks.ts";
import { AttachmentStore, Effect, type Path, type ServerConfig } from "../host.ts";
import type { Delivering } from "./deliver.ts";
import type { Stars } from "./stars.ts";

/** The asks folder, a folder in it per ask: beside the Stars directory. */
export const asksFolderOf = (starsDirectory: string, path: Path.Path) =>
  path.join(path.dirname(starsDirectory), "asks");

export const forAsks = (
  stars: Stars,
  { deliver }: Delivering,
  path: Path.Path,
  { attachmentsDir }: Pick<ServerConfig.ServerConfig["Service"], "attachmentsDir">,
): AskStars => ({
  asksFolder: asksFolderOf(stars.directory, path),
  posterOf: (threadId) =>
    Effect.map(stars.ofThread(ThreadId.make(threadId)), (own) =>
      own === undefined ? undefined : { star: own.star.id, channel: own.channel },
    ),
  tell: Effect.fn("AskStars.tell")(function* ({ star: starId, channel, text, from, key }) {
    const star = yield* stars.get(starId);
    if (star === undefined) return "gone" as const;
    yield* deliver({ star, text, from, to: channel, key, sender: "plugin" });
    return "told" as const;
  }),
  reply: Effect.fn("AskStars.reply")(function* ({ star: starId, channel, text, from, key }) {
    const star = yield* stars.get(starId);
    if (star === undefined)
      return yield* Effect.fail({ message: "The Star that asked is no more on this server." });
    yield* deliver({
      star,
      text,
      from,
      to: channel,
      key,
      sender: "user",
    });
  }),
  upload: ({ id }) =>
    Effect.sync(
      () =>
        AttachmentStore.resolveAttachmentPathById({ attachmentsDir, attachmentId: id }) ??
        undefined,
    ),
  // The reader's rule for a path from the root (`apps/pult/view/chipCandidate.ts`), and its click's,
  // which takes a name's `:12` for a line.
  opensAsChip: (file) =>
    inlineCodeFilePathCandidate(file) === file && splitFilePathPosition(file).path === file,
  projectOf: (starId) => Effect.map(stars.get(starId), (star) => star?.projectId),
});
