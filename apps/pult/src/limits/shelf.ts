import { openShelf } from "../panel/shelves.tsx";

/**
 * Whether the Limits shelf shows everything, the windows that do not warn
 * too (its Show more, or Pult: Show Usage Limits), for its component and the
 * command; closing the shelf drops it, and a reload forgets it. Whether the
 * shelf is open is the panel's (`src/panel/shelves.tsx`).
 */
let showAll = false;
const listeners = new Set<() => void>();

export const limitsShowAll = {
  get: () => showAll,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** Shows everything, or the warning windows alone (Show more, Show less). */
export function setLimitsShowAll(next: boolean): void {
  if (next === showAll) return;
  showAll = next;
  for (const listener of listeners) listener();
}

/** Pult: Show Usage Limits: the shelf opened with everything, brought into view. */
export function revealLimits(): void {
  setLimitsShowAll(true);
  openShelf("limits");
}

/** The providers, by driver, unchecked in the Limits shelf's menu, kept per client; none by default. */
const hiddenKey = "pult-shell.panel.limits-hidden-providers";
let hidden: ReadonlySet<string> = new Set<string>(
  JSON.parse(localStorage.getItem(hiddenKey) ?? "[]") as string[],
);
const hiddenListeners = new Set<() => void>();

export const limitsHiddenProviders = {
  get: () => hidden,
  subscribe(listener: () => void): () => void {
    hiddenListeners.add(listener);
    return () => hiddenListeners.delete(listener);
  },
};

/** Checks or unchecks a provider in the shelf's menu. */
export function setLimitsProviderShown(driver: string, shown: boolean): void {
  const next = new Set(hidden);
  if (shown) next.delete(driver);
  else next.add(driver);
  localStorage.setItem(hiddenKey, JSON.stringify([...next]));
  hidden = next;
  for (const listener of hiddenListeners) listener();
}
