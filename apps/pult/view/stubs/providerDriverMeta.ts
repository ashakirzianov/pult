// Stands in for `apps/web`'s `src/components/settings/providerDriverMeta.ts` (`../../stubs.ts`):
// the registry of the providers built into the contracts, without the provider
// packages (`@t3tools/provider-cursor` and the rest), which the page leaves out of
// its bundle. Their providers show by name, with no icon.
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { AntigravitySettings, ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import { makeProviderClientRegistry } from "@t3tools/provider-core/client";

import type * as Upstream from "~/components/settings/providerDriverMeta";

export const providerClients: typeof Upstream.providerClients = makeProviderClientRegistry([
  {
    driverKind: ProviderDriverKind.make("codex"),
    label: "Codex",
    settingsSchema: CodexSettings,
  },
  {
    driverKind: ProviderDriverKind.make("claudeAgent"),
    label: "Claude",
    settingsSchema: ClaudeSettings,
  },
  {
    driverKind: ProviderDriverKind.make("antigravity"),
    label: "Antigravity",
    settingsSchema: AntigravitySettings,
  },
]);
