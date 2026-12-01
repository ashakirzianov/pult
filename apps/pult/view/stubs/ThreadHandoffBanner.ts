// Stands in for `apps/web`'s `src/components/chat/ThreadHandoffBanner.tsx` (`../stubs.ts`): a thread
// moved to another machine stays open here, its banner offering the way there, where upstream's
// follower leaves it each time it shows. Every other export is upstream's.
import type * as Upstream from "~/components/chat/ThreadHandoffBanner";

export * from "~/components/chat/ThreadHandoffBanner";

export const ThreadHandoffFollower: typeof Upstream.ThreadHandoffFollower = () => null;
