/**
 * Calls `onHeight` with the height of the composer a composer-only view in `host` shows, and
 * again as it grows: upstream's composer is an overlay pinned to the bottom of the view's canvas
 * (`composer.css`), which comes and goes with the view's routes. Until the returned stop.
 */
export function followComposerHeight(
  host: HTMLElement,
  onHeight: (height: number) => void,
): () => void {
  let observed: Element | null = null;
  const sizes = new ResizeObserver(([entry]) => {
    const height = Math.ceil(entry?.borderBoxSize[0]?.blockSize ?? 0);
    if (height > 0) onHeight(height);
  });
  const overlays = new MutationObserver(() => {
    const overlay = host.querySelector("[data-chat-composer-overlay]");
    if (overlay === observed) return;
    if (observed !== null) sizes.unobserve(observed);
    observed = overlay;
    if (overlay !== null) sizes.observe(overlay);
  });
  overlays.observe(host, { childList: true, subtree: true });
  return () => {
    overlays.disconnect();
    sizes.disconnect();
  };
}
