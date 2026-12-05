import { dayBounds, fmtDay } from "./api";

export const DAY = 24 * 3600_000;
/** How far back a timeline slides when the recorder doesn't say when a camera's footage starts. */
export const REACH_BACK = 30 * DAY;

/**
 * The stretch of time the unzoomed timeline covers. Normally the last 24 hours, ending now, so live
 * sits at the right edge. A calendar day (midnight to midnight) is shown instead when the playhead
 * is older than that, or when a past date was picked and the playhead is still before today.
 */
export function timelineBounds(t: number, clock: number, pinned: boolean, tz: string): { rolling: boolean; lo: number; hi: number } {
  const today = dayBounds(clock, tz)[0];
  if (t < clock - DAY || (pinned && t < today)) { const [lo, hi] = dayBounds(t, tz); return { rolling: false, lo, hi }; }
  return { rolling: true, lo: clock - DAY, hi: clock };
}

/** Timeline labels from `a` to `b`, `step` apart and lined up on midnight in the chosen time zone. */
export function tickTimes(a: number, b: number, step: number, tz: string): number[] {
  const base = dayBounds(a, tz)[0], out: number[] = [];
  for (let m = base + Math.ceil((a - base) / step) * step; m <= b; m += step) out.push(m);
  return out;
}

/** What a timeline label at midnight reads: "Today", "Yesterday" or the date. Null for any other time. */
export function dayLabel(m: number, clock: number, tz: string): string | null {
  if (dayBounds(m, tz)[0] !== m) return null;
  const today = dayBounds(clock, tz)[0];
  return m === today ? "Today" : m === dayBounds(today - 1, tz)[0] ? "Yesterday" : fmtDay(m, tz);
}

/** "5 hr 12 min ago", for a moment within the last two days; null otherwise. */
export function fmtAgo(ms: number): string | null {
  if (ms < 0 || ms >= 2 * DAY) return null;
  const m = Math.floor(ms / 60_000), h = Math.floor(m / 60);
  if (!m) return `${Math.max(1, Math.floor(ms / 1000))} sec ago`;
  return h ? `${h} hr${m % 60 ? ` ${m % 60} min` : ""} ago` : `${m} min ago`;
}

/** "8 seconds not recorded", "3 minutes not recorded": the length of a stretch playback skipped over. */
export function fmtSkipped(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000)), m = Math.round(s / 60);
  return s < 60 ? `${s} second${s === 1 ? "" : "s"} not recorded` : `${m} minute${m === 1 ? "" : "s"} not recorded`;
}

/** Recorded ranges with the holes cut out of them: what the timeline's bar draws. Both are [from, to] ms. */
export function cutHoles(ranges: [number, number][], holes: [number, number][]): [number, number][] {
  const hs = [...holes].sort((x, y) => x[0] - y[0]), out: [number, number][] = [];
  for (const [s, e] of ranges) {
    let at = s;
    for (const [hs0, he] of hs) {
      if (he <= at || hs0 >= e) continue;
      if (hs0 > at) out.push([at, hs0]);
      at = he;
    }
    if (at < e) out.push([at, e]);
  }
  return out;
}

/** How far from an event dot, in pixels, the pointer still picks it: wider for a finger. */
export const DOT_REACH_PX = { mouse: 8, touch: 16 };

/** The event whose dot is nearest `ms` and no further than `reach` from it, if any. */
export function nearestEvent<E extends { startMs: number }>(events: E[], ms: number, reach: number): E | undefined {
  let best: E | undefined;
  for (const e of events) if (Math.abs(e.startMs - ms) <= reach && (!best || Math.abs(e.startMs - ms) < Math.abs(best.startMs - ms))) best = e;
  return best;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** "6 hours", "1.5 hours", "10 minutes": how much time a zoomed timeline shows. */
export const fmtSpan = (ms: number) => { const m = Math.round(ms / 60_000); return m >= 60 ? `${+(m / 60).toFixed(1)} hour${m === 60 ? "" : "s"}` : `${m} minute${m === 1 ? "" : "s"}`; };

/**
 * How much one wheel or pinch event zooms a timeline: a factor above 1 widens it (wheel down, pinch in),
 * below 1 narrows it. Proportional to the scroll, so a trackpad zooms smoothly and a mouse wheel a little
 * per notch. Null for a sideways scroll.
 */
export function wheelZoom(e: Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode" | "ctrlKey"> & { shiftKey?: boolean }): number | null {
  const px = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
  if (!e.ctrlKey && (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY))) return null;
  return Math.exp(clamp(e.deltaY * px, -100, 100) * (e.ctrlKey ? 0.01 : 0.004));
}

/**
 * How far one wheel event moves a zoomed timeline sideways, in pixels (positive moves later): a sideways
 * swipe, or Shift with a mouse wheel. Null for anything that zooms instead (see `wheelZoom`).
 */
export function wheelPan(e: Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode" | "ctrlKey"> & { shiftKey?: boolean }): number | null {
  if (wheelZoom(e) !== null) return null;
  const px = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
  return (Math.abs(e.deltaX) >= Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * px;
}

/** The closest the player's and the wall's timelines zoom: one minute across. */
export const MIN_SPAN = 60_000;
/** Where the zoom buttons and keys stop on the way in or out, besides the whole timeline and `MIN_SPAN`. */
const ZOOM_STOPS = [6 * 3600_000, 3600_000, 600_000];
/**
 * A timeline's zoom: how much time it shows (Infinity for all of it), where that stretch starts (null to
 * place it around the playhead), and whether the viewer moved it themselves (`free`: then it stays put
 * even when the playhead is elsewhere).
 */
export type Zoom = { span: number; start: number | null; free?: boolean };
export const UNZOOMED: Zoom = { span: Infinity, start: null };

/**
 * The stretch a timeline at `z` shows. `[lo, hi]` is its home, what it shows unzoomed and the widest it
 * gets; `reach` is how far it can be slid (the oldest recording to now), home by default. Zoomed in, it
 * holds still while the playhead `t` is inside it, so clicks and drags land where aimed, and re-centres
 * within home when the playhead leaves (live sits near the right edge). Slid by the viewer, it holds
 * still wherever the playhead is.
 */
export function zoomedView(z: Zoom, t: number, lo: number, hi: number, live: boolean, reach: [number, number] = [lo, hi]): [number, number] {
  const span = Math.min(z.span, hi - lo), s = z.start, [r0, r1] = reach;
  if (s === null && span >= hi - lo) return [lo, hi];
  if (z.free && s !== null) { const a = clamp(s, r0, Math.max(r0, r1 - span)); return [a, a + span]; }
  const fits = s !== null && s >= r0 && s + span <= r1 && t >= s && t <= s + span;
  if (fits) return [s, s + span];
  const a = clamp(t - span * (live ? 0.9 : 0.5), lo, hi - span);
  return [a, a + span];
}

/**
 * Zooms by `factor` (above 1 widens), keeping the moment at `frac` of the width in place, or the
 * playhead when `frac` is undefined (the buttons and keys). The playhead never leaves the view, so the
 * zoom drifts towards it when the pointer is far from it. A view the viewer slid away from the
 * playhead stays where it is: it zooms around the pointer, or its middle.
 */
export function zoomTimeline(z: Zoom, factor: number, frac: number | undefined, t: number, lo: number, hi: number, live: boolean, reach: [number, number] = [lo, hi]): Zoom {
  const [a, b] = zoomedView(z, t, lo, hi, live, reach), full = hi - lo, [r0, r1] = reach;
  const span = clamp((b - a) * factor, Math.min(MIN_SPAN, full), full);
  const away = !!z.free && (t < a || t > b);
  if (span >= full && !away) return UNZOOMED;
  const f = frac ?? (away ? 0.5 : clamp((t - a) / (b - a), 0, 1)), at = a + f * (b - a);
  const s = clamp(away ? at - f * span : clamp(at - f * span, t - span, t), r0, Math.max(r0, r1 - span));
  return z.free ? { span, start: s, free: true } : { span, start: s };
}

/**
 * Slides a timeline `by` milliseconds (positive is later), within `reach`. The view then stays put,
 * wherever the playhead is, until `followPlayhead`.
 */
export function panTimeline(z: Zoom, by: number, t: number, lo: number, hi: number, live: boolean, reach: [number, number] = [lo, hi]): Zoom {
  const [a, b] = zoomedView(z, t, lo, hi, live, reach), [r0, r1] = reach;
  const s = clamp(a + by, r0, Math.max(r0, r1 - (b - a)));
  return s === a ? z : { span: b - a, start: s, free: true };
}

/**
 * Hands a slid timeline back to the playhead: re-centred on it within home (`start` null), or kept
 * where it is when the playhead was just put inside it (`start`, the view's current start).
 */
export const followPlayhead = (z: Zoom, start: number | null = null): Zoom => (z.span === Infinity ? z : { span: z.span, start });

/** Where the playhead is against a zoomed timeline's view: before it, after it, or in it. */
export const playheadSide = (t: number, a: number, b: number): -1 | 0 | 1 => (t < a ? -1 : t > b ? 1 : 0);

/** The span the zoom buttons and keys go to next from `span`: the next stop in (`dir` 1) or out (-1). */
export function nextZoomStop(span: number, dir: 1 | -1, full: number): number {
  const stops = [full, ...ZOOM_STOPS.filter((s) => s < full), MIN_SPAN];
  return dir > 0 ? (stops.find((s) => s < span * 0.99) ?? MIN_SPAN) : (stops.findLast((s) => s > span * 1.01) ?? full);
}
