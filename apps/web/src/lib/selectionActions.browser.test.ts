import { describe, expect, it, vi } from "vite-plus/test";
import { fakeTimers } from "../../test/render";
import { observeSelectionActions } from "./selectionActions";

describe("observeSelectionActions", () => {
  it("follows a selection in a frame that runs no script, hearing its document scroll", async () => {
    using stack = new DisposableStack();
    const frame = stack.adopt(document.createElement("iframe"), (e) => e.remove());
    frame.setAttribute("sandbox", "allow-same-origin");
    frame.srcdoc = "<!doctype html><p>Text</p>";
    const loaded = new Promise((resolve) =>
      frame.addEventListener("load", resolve, { once: true }),
    );
    document.body.append(frame);
    await loaded;
    const doc = frame.contentDocument!;
    const element = doc.documentElement;
    stack.use(fakeTimers());
    const onSelection = vi.fn();
    const onDismiss = vi.fn();
    const actions = observeSelectionActions({
      element,
      scrollTarget: doc,
      onSelection,
      onDismiss,
    });
    stack.defer(() => actions.dispose());

    element.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, button: 0 }),
    );
    element.dispatchEvent(
      new MouseEvent("mouseup", { bubbles: true, button: 0, detail: 1, clientX: 4, clientY: 6 }),
    );
    vi.advanceTimersByTime(20);
    expect(onSelection.mock.calls).toEqual([[{ x: 4, y: 6 }]]);

    onDismiss.mockClear();
    doc.dispatchEvent(new Event("scroll"));
    expect(onDismiss.mock.calls).toEqual([["cancel"]]);
  });

  it("consumes Escape only while an action element is shown", () => {
    using stack = new DisposableStack();
    // A side chat pane listens around the viewport; the main chat listens on the window.
    const pane = stack.adopt(document.body.appendChild(document.createElement("div")), (e) =>
      e.remove(),
    );
    const element = pane.appendChild(document.createElement("div"));
    let actionElement: HTMLElement | null = document.createElement("button");
    const onDismiss = vi.fn(() => {
      actionElement = null;
    });
    const actions = observeSelectionActions({
      element,
      getActionElement: () => actionElement,
      onSelection: () => {},
      onDismiss,
    });
    stack.defer(() => actions.dispose());
    const reached: string[] = [];
    const onPane = () => reached.push("pane");
    const onWindow = () => reached.push("window");
    pane.addEventListener("keydown", onPane);
    window.addEventListener("keydown", onWindow);
    stack.defer(() => {
      pane.removeEventListener("keydown", onPane);
      window.removeEventListener("keydown", onWindow);
    });
    const escape = (target: EventTarget) => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };

    expect(escape(element)).toBe(true);
    expect(reached).toEqual([]);
    expect(escape(element)).toBe(false);
    expect(reached).toEqual(["pane", "window"]);

    reached.length = 0;
    actionElement = document.createElement("button");
    expect(escape(document.body)).toBe(true);
    expect(reached).toEqual([]);
    expect(onDismiss).toHaveBeenCalledTimes(3);
  });
});
