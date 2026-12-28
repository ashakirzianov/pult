// The Stars and the user as the channels reach them (`channels/rows.ts`, `ChannelPeople`): two
// features of one plugin, so a port rather than a contract call, as `forAsks.ts` is for the asks.
import { ThreadId } from "@t3tools/contracts/baseSchemas";

import type { AskStars } from "../asks/asks.ts";
import type { ChannelPeople } from "../channels/rows.ts";
import type { ExtensionHost } from "../extension.ts";
import { Effect } from "../host.ts";
import { childTag } from "./channels.ts";
import { starName } from "./record.ts";
import type { Stars } from "./stars.ts";

const CHILD_TAG_PREFIX = childTag("");

export const forChannels = (
  stars: Stars,
  host: ExtensionHost,
  username: ChannelPeople["username"],
  { upload, opensAsChip }: Pick<AskStars, "upload" | "opensAsChip">,
): ChannelPeople => {
  const named = (star: { readonly id: string; readonly name: string }) => ({
    id: star.id,
    name: starName(star),
  });
  return {
    username,
    starOf: Effect.fn("ChannelPeople.starOf")(
      function* (thread) {
        const own = yield* stars.ofThread(ThreadId.make(thread));
        if (own !== undefined) return named(own.star);
        // A thread a Star launched carries its tag (`childTag`).
        const tag = (yield* host.threads.get(thread))?.tags.find((each) =>
          each.startsWith(CHILD_TAG_PREFIX),
        );
        const star =
          tag === undefined ? undefined : yield* stars.get(tag.slice(CHILD_TAG_PREFIX.length));
        return star === undefined ? undefined : named(star);
      },
      Effect.mapError((error) => ({ message: error.message })),
    ),
    stars: stars.list.pipe(
      Effect.map((all) => all.map(named)),
      Effect.mapError((error) => ({ message: error.message })),
    ),
    upload,
    opensAsChip,
  };
};
