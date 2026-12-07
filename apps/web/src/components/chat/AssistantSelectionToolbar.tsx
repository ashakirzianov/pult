import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  MessageId,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { QuoteIcon, Volume2Icon } from "lucide-react";
import {
  type RefObject,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import {
  isSelectionRectVisible,
  isSelectionTextVisible,
  observeSelectionActions,
  resolveSelectionActionPosition,
  type SelectionActionPoint,
} from "~/lib/selectionActions";
import { Button } from "../ui/button";
import { BackgroundThreadContext } from "./backgroundThread";

export function AssistantSelectionToolbar({
  viewport,
  threadRef,
  onCite,
  readFromHere,
}: {
  viewport: HTMLElement | null;
  threadRef: ScopedThreadRef;
  onCite?: (citation: AssistantCitation, sourceAnchor: AssistantCitationSourceAnchor) => boolean;
  /** Reads a reply aloud from the start of the selection. */
  readFromHere?: {
    readonly canRead: (messageId: MessageId) => boolean;
    readonly read: (messageId: MessageId, node: Node, offset: number) => void;
  };
}) {
  const [selection, setSelection] = useState<{
    citation: AssistantCitation;
    position: SelectionActionPoint;
    sourceAnchor: AssistantCitationSourceAnchor;
  } | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and keydown to track text selections in the viewport
  useEffect(() => {
    if (!viewport) return;
    const clear = () => setSelection(null);
    const update = (pointer: SelectionActionPoint | null) => {
      const nativeSelection = window.getSelection();
      const captured = captureAssistantTextSelection(viewport, nativeSelection);
      const messageId = captured?.source.dataset.assistantCitationSource;
      if (!captured || !messageId) {
        clear();
        return;
      }
      const rect = captured.range.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      if (!isSelectionRectVisible(rect, [viewportRect])) {
        clear();
        return;
      }
      if (!isSelectionTextVisible(captured.range, viewport, viewportRect)) {
        clear();
        return;
      }
      const rects = captured.range.getClientRects();
      const pointerOnText =
        pointer !== null &&
        Array.from(rects).some(
          (line) =>
            pointer.x >= line.left - 8 &&
            pointer.x <= line.right + 8 &&
            pointer.y >= line.top - 8 &&
            pointer.y <= line.bottom + 8,
        );
      setSelection({
        sourceAnchor: { source: captured.source, range: captured.range, viewport },
        citation: {
          version: 1,
          ...threadRef,
          messageId: MessageId.make(messageId),
          ...captured.selector,
        },
        position: resolveSelectionActionPosition({
          bounds: viewportRect,
          selectionRect: rects.item(rects.length - 1) ?? rect,
          pointer: pointerOnText ? pointer : null,
          viewport: { width: window.innerWidth, height: window.innerHeight },
        }),
      });
    };
    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;
    const focusActions = (event: KeyboardEvent) => {
      const toolbar = toolbarRef.current;
      if (
        event.key !== "Tab" ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing ||
        event.defaultPrevented ||
        !toolbar ||
        toolbar.contains(event.target as Node)
      ) {
        return;
      }
      const action = toolbar.querySelector<HTMLButtonElement>("button:enabled");
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      action.focus({ preventScroll: true });
    };
    // Tab belongs to the foreground chat; a background timeline only follows its selection.
    if (!backgroundThread) document.addEventListener("keydown", focusActions, true);
    document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      document.removeEventListener("keydown", focusActions, true);
      document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [backgroundThread, threadRef, viewport]);

  const tooLong =
    selection !== null && selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = (comment?: string) => {
    if (!selection || !onCite) return false;
    // Pult: a typed character starts the citation's comment.
    const citation = comment ? { ...selection.citation, comment } : selection.citation;
    if (tooLong || !onCite(citation, selection.sourceAnchor)) return false;
    window.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
  // Pult: typing while the toolbar shows cites the selection ("Type to cite").
  const citeTyped = useEffectEvent((event: KeyboardEvent) => {
    if (!isCitationKey(event)) return;
    const active = document.activeElement;
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
    const anchor = window.getSelection()?.anchorNode ?? null;
    if (active instanceof HTMLElement && active.isContentEditable && active.contains(anchor)) {
      return;
    }
    if (cite(event.key)) {
      event.preventDefault();
      event.stopPropagation();
    }
  });
  const citable = selection !== null && onCite !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a document keydown listener, held while the toolbar shows, so typing anywhere cites while the toolbar shows: a document listener
  useEffect(() => {
    // A background thread's global listeners stand down, as upstream's Tab does above.
    if (!citable || backgroundThread) return;
    document.addEventListener("keydown", citeTyped, true);
    return () => document.removeEventListener("keydown", citeTyped, true);
  }, [backgroundThread, citable]);

  if (!selection) return null;
  const { messageId } = selection.citation;
  const readable = readFromHere?.canRead(messageId) === true;
  const read = () => {
    const { range } = selection.sourceAnchor;
    readFromHere?.read(messageId, range.startContainer, range.startOffset);
    window.getSelection()?.removeAllRanges();
    dismiss();
  };
  if (!onCite && !readable) return null;
  return (
    <SelectionCiteButton
      toolbarRef={toolbarRef}
      position={selection.position}
      tooLong={tooLong}
      {...(onCite ? { onCite: () => cite() } : {})}
      {...(readable ? { onRead: read } : {})}
      onDismiss={dismiss}
    />
  );
}

/** Pult: a key that starts a citation's comment: one printable character with no chord. */
export function isCitationKey(event: KeyboardEvent): boolean {
  return (
    !event.defaultPrevented &&
    !event.isComposing &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    event.key.length === 1 &&
    event.key.trim() !== ""
  );
}

/**
 * The actions on a selection, "Type to cite" and upstream's "Read from here", at `position` in the window.
 * Pult: apart from the toolbar so the shell's reader shows the same cite action
 * (`apps/pult/view/ReaderSelection.tsx`), which holds its button by `buttonRef`.
 */
export function SelectionCiteButton({
  toolbarRef,
  buttonRef,
  position,
  tooLong,
  onCite,
  onRead,
  onDismiss,
}: {
  toolbarRef?: RefObject<HTMLDivElement | null>;
  buttonRef?: RefObject<HTMLButtonElement | null>;
  position: SelectionActionPoint;
  tooLong: boolean;
  onCite?: () => void;
  onRead?: () => void;
  onDismiss: () => void;
}) {
  const gt = useGT();
  const ownToolbarRef = useRef<HTMLDivElement>(null);
  const toolbarNode = toolbarRef ?? ownToolbarRef;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and clamps its position inside the window before paint
  useLayoutEffect(() => {
    const toolbar = toolbarNode.current;
    if (!toolbar) return;
    const rect = toolbar.getBoundingClientRect();
    toolbar.style.left = `${Math.max(8, Math.min(position.x, window.innerWidth - rect.width - 8))}px`;
    toolbar.style.top = `${Math.max(8, Math.min(position.y, window.innerHeight - rect.height - 8))}px`;
  }, [toolbarNode, position]);

  return createPortal(
    <div
      ref={toolbarNode}
      role="toolbar"
      aria-label={gt`Selection actions`}
      data-assistant-selection-toolbar=""
      className="fixed z-50 flex max-w-[calc(100vw-1rem)] gap-1"
      style={{ left: position.x, top: position.y }}
      onPointerDown={(event) => event.preventDefault()}
      // Pult: a click leaves the keyboard where it is, in a reader's frame too, whose blur would dismiss this.
      onMouseDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          onDismiss();
        }
      }}
    >
      {onCite ? (
        <Button
          ref={buttonRef}
          type="button"
          size="xs"
          variant="glass"
          disabled={tooLong}
          aria-label={tooLong ? gt`Selection is too long to cite` : gt`Cite selection in composer`}
          onClick={onCite}
        >
          <QuoteIcon aria-hidden="true" className="size-3.5" />
          {tooLong ? gt`Shorten selection` : gt`Type to cite`}
        </Button>
      ) : null}
      {onRead ? (
        <Button type="button" size="xs" variant="glass" onClick={onRead}>
          <Volume2Icon aria-hidden="true" className="size-3.5" />
          {gt`Read from here`}
        </Button>
      ) : null}
    </div>,
    document.body,
  );
}
