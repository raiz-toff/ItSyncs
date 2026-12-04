/**
 * Keeps the page still while a dialog is open. It stands in for `react-remove-scroll`, which adds a
 * style element while the page runs: our policy allows no such element. The scroll bar of the page
 * stays where it is, so nothing moves.
 */
import { type ElementType, type ReactNode, type Ref, useLayoutEffect } from "react";

let open = 0;

/** Whether something between the target and the page can still scroll that way. */
function canScroll(target: EventTarget | null, down: boolean): boolean {
  let el = target instanceof Element ? target.closest<HTMLElement>("[data-scroll]") : null;
  while (el !== null) {
    const left = down ? el.scrollHeight - el.clientHeight - el.scrollTop : el.scrollTop;
    if (left > 1) return true;
    el = el.parentElement?.closest<HTMLElement>("[data-scroll]") ?? null;
  }
  return false;
}

let touchY = 0;
const onStart = (e: TouchEvent): void => {
  touchY = e.touches[0]?.clientY ?? 0;
};
const onTouch = (e: TouchEvent): void => {
  // Two fingers make the page larger. A slider is moved sideways.
  if (e.touches.length > 1 || !e.cancelable) return;
  if (e.target instanceof Element && e.target.closest("[role=slider]") !== null) return;
  if (!canScroll(e.target, (e.touches[0]?.clientY ?? 0) < touchY)) e.preventDefault();
};
const onWheel = (e: WheelEvent): void => {
  if (!e.ctrlKey && !canScroll(e.target, e.deltaY > 0)) e.preventDefault();
};

function hold(): () => void {
  open += 1;
  if (open === 1) {
    addEventListener("wheel", onWheel, { passive: false });
    addEventListener("touchstart", onStart, { passive: true });
    addEventListener("touchmove", onTouch, { passive: false });
  }
  return () => {
    open -= 1;
    if (open > 0) return;
    removeEventListener("wheel", onWheel);
    removeEventListener("touchstart", onStart);
    removeEventListener("touchmove", onTouch);
  };
}

interface Props {
  readonly as?: ElementType;
  readonly enabled?: boolean;
  readonly allowPinchZoom?: boolean;
  readonly shards?: unknown;
  readonly removeScrollBar?: boolean;
  readonly children?: ReactNode;
  readonly ref?: Ref<HTMLElement>;
}

export function RemoveScroll({
  as: As = "div",
  enabled = true,
  allowPinchZoom: _pinch,
  shards: _shards,
  removeScrollBar: _bar,
  ...rest
}: Props): ReactNode {
  useLayoutEffect(() => (enabled ? hold() : undefined), [enabled]);
  return <As {...rest} />;
}

export default RemoveScroll;
