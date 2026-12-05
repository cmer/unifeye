"use client";

/** The drag in progress on each row of times, by row. */
const drags = new WeakMap<Element, { x: number; moved: boolean }>();

/**
 * Pointer handlers for the row of times under a timeline: dragging it slides the timeline (`pan`, given
 * how far the pointer moved as a share of the row's width, positive for later), and a tap that doesn't
 * move jumps to that spot (`tap`). Buttons in the row keep their own clicks.
 */
export function labelDrag(pan: (frac: number) => void, tap: (el: HTMLElement, clientX: number) => void) {
  return {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if ((e.target as HTMLElement).closest("button")) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      drags.set(e.currentTarget, { x: e.clientX, moved: false });
    },
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
      const s = drags.get(e.currentTarget);
      if (!s || !e.buttons) return;
      const dx = e.clientX - s.x;
      if (!s.moved && Math.abs(dx) < 4) return;
      s.moved = true; s.x = e.clientX;
      pan(-dx / (e.currentTarget.clientWidth || 1));
    },
    onPointerUp: (e: React.PointerEvent<HTMLElement>) => {
      const s = drags.get(e.currentTarget);
      drags.delete(e.currentTarget);
      if (s && !s.moved) tap(e.currentTarget, e.clientX);
    },
    onPointerCancel: (e: React.PointerEvent<HTMLElement>) => { drags.delete(e.currentTarget); },
  };
}
