import type { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import type { IFileService } from "@codingame/monaco-vscode-api/vscode/vs/platform/files/common/files.service";

import { PULT_SCHEME } from "./paths.ts";

/** Pult's refusal of a move or a copy, thrown before anything is written. */
export interface MoveCopyChecks {
  readonly checkMove: (source: URI, target: URI) => Promise<void>;
  readonly checkCopy: (source: URI, target: URI) => Promise<void>;
}

/**
 * The workbench's file service asks Pult before it moves or copies between
 * two `pult:` resources (`pult/decisions`, `refuse-before-replace`). Its
 * `move` and `copy` delete an existing target, then call the provider's
 * `rename` or `copy`, so a refusal there came after the target was gone. The
 * four public methods are wrapped on the live service: `canMove` and
 * `canCopy` answer Pult's refusal, `move` and `copy` throw it, ahead of the
 * workbench's own conflict check, so the Replace question is never asked of
 * a move Pult refuses. Any other pair runs the workbench's own. Checked again
 * at a workbench bump: the typecheck holds the four signatures.
 */
export function guardMoveCopy(fileService: IFileService, checks: MoveCopyChecks): void {
  const canMove = fileService.canMove.bind(fileService);
  const canCopy = fileService.canCopy.bind(fileService);
  const move = fileService.move.bind(fileService);
  const copy = fileService.copy.bind(fileService);
  define(
    fileService,
    "canMove",
    async (source, target, overwrite) =>
      (ours(source, target) ? await refusal(checks.checkMove(source, target)) : undefined) ??
      canMove(source, target, overwrite),
  );
  define(
    fileService,
    "canCopy",
    async (source, target, overwrite) =>
      (ours(source, target) ? await refusal(checks.checkCopy(source, target)) : undefined) ??
      canCopy(source, target, overwrite),
  );
  define(fileService, "move", async (source, target, overwrite) => {
    if (ours(source, target)) await checks.checkMove(source, target);
    return move(source, target, overwrite);
  });
  define(fileService, "copy", async (source, target, overwrite) => {
    if (ours(source, target)) await checks.checkCopy(source, target);
    return copy(source, target, overwrite);
  });
}

/**
 * The method defined on the service object every caller holds. That object
 * is the instantiation service's lazy proxy of the file service, which keeps
 * each method it hands out, bound, and answers that before the instance; an
 * assignment would go through to the instance, where no caller reads it.
 */
function define<K extends "canMove" | "canCopy" | "move" | "copy">(
  fileService: IFileService,
  key: K,
  method: IFileService[K],
): void {
  Object.defineProperty(fileService, key, { value: method, configurable: true, writable: true });
}

/** Two `pult:` resources; the same one is the workbench's own no-op. */
function ours(source: URI, target: URI): boolean {
  return (
    source.scheme === PULT_SCHEME &&
    target.scheme === PULT_SCHEME &&
    source.toString() !== target.toString()
  );
}

/** The check's error, as `canMove` and `canCopy` answer one, or undefined where it passes. */
async function refusal(check: Promise<void>): Promise<Error | undefined> {
  try {
    await check;
    return undefined;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
}
