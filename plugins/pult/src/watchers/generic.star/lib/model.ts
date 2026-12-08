import type { Context } from "@pult/watcher";

/** What a thread runs on, as `pult.models.list` names it: a provider's `instanceId`, one of its models' `id`, and options where it takes some. */
export type ModelSelection = Parameters<Context["pult"]["threads"]["launch"]>[0]["modelSelection"];

/**
 * The models this Star prefers for each purpose, best first. A purpose is a key here, its list empty
 * until the Star has a preference for it; a watcher picks with `model(pult, { for: "<purpose>" })`,
 * and a purpose no key names does not typecheck. Onboarding fills it with the user from the
 * providers there are; reflection may change it.
 */
const preferences = {
  channel: [],
  onboarding: [],
  build: [],
  review: [],
  research: [],
  reflection: [],
} satisfies Readonly<Record<string, ReadonlyArray<ModelSelection>>>;

export type Purpose = keyof typeof preferences;

type Providers = Awaited<ReturnType<Context["pult"]["models"]["list"]>>;
type Limits = Awaited<ReturnType<Context["pult"]["limits"]["get"]>>;

/**
 * The model a purpose runs on: the first of `preferred` that a provider here runs and whose account
 * is not at its limit, else the first model of the first provider not at its limit. A provider is at
 * its limit where an account of its kind that this server reads itself, through no usage hub, has used
 * up a window. Throws where no provider is left.
 */
export const pick = (
  preferred: ReadonlyArray<ModelSelection>,
  providers: Providers,
  limits: Limits,
): ModelSelection => {
  const limited = new Set(
    limits.accounts
      .filter(
        (account) =>
          account.hub === null && account.windows.some((window) => window.usedPercent >= 100),
      )
      .map((account) => account.provider),
  );
  const open = providers.filter((provider) => !limited.has(provider.driver));
  const chosen = preferred.find((choice) =>
    open.some(
      (provider) =>
        provider.instanceId === choice.instanceId &&
        provider.models.some((each) => each.id === choice.model),
    ),
  );
  if (chosen !== undefined) return chosen;
  const [first] = open.flatMap((provider) =>
    provider.models.map((each) => ({ instanceId: provider.instanceId, model: each.id })),
  );
  if (first === undefined)
    throw new Error(
      `No provider here can run a thread: ${providers.length === 0 ? "none is enabled and available" : "each one has no model or is at its usage limit"}.`,
    );
  return first;
};

/** The model for a launch of `purpose`, by `preferences` and what this server runs now. */
export const model = async (
  pult: Context["pult"],
  { for: purpose }: { readonly for: Purpose },
): Promise<ModelSelection> =>
  pick(preferences[purpose], await pult.models.list(), await pult.limits.get());
