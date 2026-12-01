// Stands in for `apps/web`'s `src/components/GitHubStarPrompt.tsx` (`../../stubs.ts`):
// counts no prompts and never asks to star upstream's repository.
import type * as Upstream from "~/components/GitHubStarPrompt";

export const recordPromptSent: typeof Upstream.recordPromptSent = async () => {};
