import type { M, Msg } from "gt-react";

export type MessageResolver = M;

// Pult: the shell's view reads its messages through apps/web, whose gt-react is the one its
// provider holds (`apps/pult/view/DetailsViewRows.tsx`).
export { useMessages } from "gt-react";

/** `T` as a constant table holds it: its `label` is still a `msg()` message for `m()` to resolve. */
export type Unresolved<T> = T extends unknown
  ? Omit<T, "label"> & { readonly label: string | Msg }
  : never;
