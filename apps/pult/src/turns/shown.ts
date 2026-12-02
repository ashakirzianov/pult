/**
 * The turn a reply from the page answers (`ExtensionSendInput.last`): the last of the turns shown
 * with none before it unread, so a turn that could not be read is never counted as seen.
 */
export function lastShown(
  files: ReadonlyArray<string>,
  reads: ReadonlyArray<{ readonly text: string } | { readonly failed: string }>,
): string | undefined {
  const unread = reads.findIndex((read) => "failed" in read);
  return unread === -1 ? files.at(-1) : files[unread - 1];
}
