/**
 * Which of the view's React roots mounts upstream's dialog hosts, so a dialog shows once
 * whatever the number of roots (`ThreadView.tsx`): the root the user last pressed or typed in,
 * else the first made. A host reads its root's router (`AddProjectToMachineDialog` moves the
 * draft its route names), and the user's input in a root comes before any dialog it opens.
 * Only input claims, never focus a script moves, and a modal dialog keeps input from every
 * root, so an open dialog stays where it opened.
 */
export function makeDialogHosts<Root>() {
  const roots: Root[] = [];
  let owner: Root | undefined;
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  return {
    add(root: Root) {
      roots.push(root);
      if (owner !== undefined) return;
      owner = root;
      changed();
    },
    /** The user's input in `root`: its hosts mount from now on, before what the input opens. */
    claim(root: Root) {
      if (owner === root) return;
      owner = root;
      changed();
    },
    /** `root` is gone for good: another mounts the hosts. */
    remove(root: Root) {
      const index = roots.indexOf(root);
      if (index === -1) throw new Error("A root the dialog hosts never had was removed.");
      roots.splice(index, 1);
      if (owner !== root) return;
      owner = roots[0];
      changed();
    },
    owns: (root: Root) => owner === root,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
