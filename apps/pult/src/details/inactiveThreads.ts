/** Whether a Star's Channels shelf shows the stale threads below its channels (`isStaleThread`), its Show Inactive Threads, per client; off by default. */
const key = "pult-shell.details.show-inactive-threads";
let showInactive = localStorage.getItem(key) === "true";
const listeners = new Set<() => void>();

export const inactiveThreadsShown = {
  get: () => showInactive,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

export function setInactiveThreadsShown(next: boolean): void {
  localStorage.setItem(key, String(next));
  showInactive = next;
  for (const listener of listeners) listener();
}
