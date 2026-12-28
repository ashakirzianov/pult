import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createContext } from "react";

import { useRightPanelStore } from "../../rightPanelStore";

type FileLinkOpener = (
  threadRef: ScopedThreadRef,
  relativePath: string,
  line: number | undefined,
) => void | Promise<string | undefined>;

/** The side panel, unless the surface hosts the file dialog: a link elsewhere would open nothing. */
export const FileLinkOpenerContext = createContext<FileLinkOpener>(
  (threadRef, relativePath, line) =>
    // Pult: the caller shows a miss, which Pult's panel answers (`rightPanelStore.ts`).
    useRightPanelStore
      .getState()
      .openFile(threadRef, relativePath, line, undefined, undefined, true),
);
