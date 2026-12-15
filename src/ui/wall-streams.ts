/** How long scrolling must pause before newly scrolled-in wall tiles start streaming. */
export const SCROLL_SETTLE_MS = 250;

/**
 * Chooses which wall tiles stream right now.
 *
 * When settled (`scrollKept` is null), the first `max` visible tiles play plus any started by
 * pointing at them (`extra`). While scrolling (`scrollKept` is the list that was playing when
 * scrolling began), off-screen tiles stop at once so their slots are freed, tiles still on screen
 * keep playing without flickering, and newly visible rows wait until scrolling pauses. Without that
 * wait, scrolling across a large wall sends a WHEP offer for every row passed and can exhaust the
 * session's stream limit before cold-starting offers finish.
 */
export function nextPlayIds(o: {
  shown: readonly string[];
  visible: readonly string[];
  extra: readonly string[];
  max: number;
  scrollKept: readonly string[] | null;
}): string[] {
  const vis = new Set(o.visible), ext = new Set(o.extra);
  if (o.scrollKept !== null) {
    const kept = new Set(o.scrollKept);
    return o.shown.filter((id) => kept.has(id) && (vis.has(id) || ext.has(id)));
  }
  const first = new Set(o.shown.filter((id) => vis.has(id)).slice(0, o.max));
  return o.shown.filter((id) => first.has(id) || ext.has(id));
}
