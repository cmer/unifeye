import { zonedParts, zonedToUtc } from "./api";

/**
 * The pure half of the command palette (`command-palette.tsx`): matching names against what was typed,
 * and reading a date or time out of it.
 */

/** How well `name` matches `query`, or 0 for no match. Every word typed must match: the start of a word scores highest, then anywhere inside, then initials in order ("fd" for "Front door"). */
export function matchScore(name: string, query: string): number {
  const n = name.toLowerCase(), q = query.toLowerCase().trim();
  if (!q) return 1;
  const words = n.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  let score = n === q ? 100 : n.startsWith(q) ? 50 : 0;
  for (const tok of q.split(/\s+/)) {
    if (words.some((w) => w.startsWith(tok))) score += 3;
    else if (n.includes(tok)) score += 2;
    else if (tok.length > 1 && inOrder(n, tok)) score += 1;
    else return 0;
  }
  return score;
}
const inOrder = (s: string, sub: string) => { let i = 0; for (const c of s) if (c === sub[i]) i++; return i === sub.length; };

/** Items in best-match order; ties keep their given order. */
export function rank<T extends { name: string }>(items: T[], query: string): T[] {
  return items.map((it, i) => ({ it, i, s: matchScore(it.name, query) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.it);
}

export interface When {
  ms: number;
  /** The words that weren't part of the date or time, to match camera and view names. */
  rest: string;
  /** Whether a time of day was given (otherwise it is the start of the day). */
  hasTime: boolean;
  /** Whether seconds were given, so they are worth showing. */
  hasSeconds: boolean;
  /** Clearly meant as a time ("3pm", "yesterday", "dec 3"), rather than a word that could also be in a name ("sun"). */
  strong: boolean;
  /** Later than now even after reading it as the most recent such moment. */
  future: boolean;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const month = (t: string) => { const i = MONTHS.indexOf(t.slice(0, 3)); return i >= 0 && (t.length === 3 || "january february march april may june july august september sept october november december".split(" ").includes(t)) ? i + 1 : 0; };
const DAYS: Record<string, number> = { sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, weds: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6 };
const UNITS: [RegExp, number][] = [[/^(s|secs?|seconds?)$/, 1000], [/^(m|mins?|minutes?)$/, 60_000], [/^(h|hrs?|hours?)$/, 3_600_000], [/^(d|days?)$/, 86_400_000], [/^(w|wks?|weeks?)$/, 604_800_000]];
const unit = (u: string) => UNITS.find(([re]) => re.test(u))?.[1] ?? 0;
const dayNum = (t: string) => { const m = /^(\d{1,2})(st|nd|rd|th)?$/.exec(t); const d = m ? Number(m[1]) : 0; return d >= 1 && d <= 31 ? d : 0; };
const fullYear = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));

/** Whether this browser writes dates day first (12/3 is 12 March), going by its own formatting. */
export function dayFirst(): boolean {
  const p = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(0).map((x) => x.type);
  return p.indexOf("day") < p.indexOf("month");
}

/**
 * Reads a date, a time or both out of what was typed, in the zone `tz`: "3pm", "15:30", "15h30", "noon",
 * "yesterday 9am", "monday", "dec 3", "3 december 2026", "2026-12-03", "12/3", "2h ago". A time without a
 * day is the latest such time not in the future; a day without a year likewise. Returns null if
 * nothing in it reads as a time.
 */
export function parseWhen(query: string, now: number, tz: string, opts: { dayFirst?: boolean } = {}): When | null {
  const toks = query.toLowerCase().replace(/,/g, " ").split(/\s+/).filter(Boolean);
  const rest: string[] = [];
  let date: { y?: number; m: number; d: number } | null = null, weekday: number | null = null, back = 0;
  let time: { h: number; mi: number; s: number } | null = null, hasSeconds = false, ago: number | null = null, strong = false;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i], next = toks[i + 1] ?? "", after = toks[i + 2] ?? "";
    let m: RegExpExecArray | null;
    // "2h ago", "2 hours ago", "-2h"
    if (ago === null && (m = /^(\d+(?:\.\d+)?)([a-z]*)$/.exec(t)) && m[2] && unit(m[2]) && next === "ago") { ago = Number(m[1]) * unit(m[2]); i++; strong = true; continue; }
    if (ago === null && /^\d+(\.\d+)?$/.test(t) && unit(next) && after === "ago") { ago = Number(t) * unit(next); i += 2; strong = true; continue; }
    if (ago === null && (m = /^-(\d+(?:\.\d+)?)([a-z]+)$/.exec(t)) && unit(m[2])) { ago = Number(m[1]) * unit(m[2]); strong = true; continue; }
    if (!time) {
      // "3pm", "3 pm", "3:15", "15:30:10", "3:15p", "15h", "15h30", "noon", "midnight"
      if (t === "noon" || t === "midnight") { time = { h: t === "noon" ? 12 : 0, mi: 0, s: 0 }; strong = true; continue; }
      m = /^(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?(am?|pm?)?$/.exec(t) ?? /^(\d{1,2})h(\d{2})?()()$/.exec(t);
      const suffix = m?.[4] || (next === "am" || next === "pm" ? next : "");
      if (m && (m[2] !== undefined || suffix || t.includes("h"))) {
        let h = Number(m[1]);
        const mi = Number(m[2] ?? 0), s = Number(m[3] ?? 0);
        if (suffix) { if (h < 1 || h > 12) { rest.push(t); continue; } h = (h % 12) + (suffix.startsWith("p") ? 12 : 0); }
        if (h > 23 || mi > 59 || s > 59) { rest.push(t); continue; }
        time = { h, mi, s }; hasSeconds = !!m[3]; strong = true;
        if (!m[4] && suffix) i++;
        continue;
      }
    }
    if (!date && weekday === null) {
      if (t === "today" || t === "yesterday") { back = t === "today" ? 0 : 1; date = { m: 0, d: 0 }; strong = true; continue; }
      if (t in DAYS) { weekday = DAYS[t]; strong ||= t.length > 3; continue; }
      // 2026-12-03
      if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t))) { date = { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) }; strong = true; continue; }
      // 12/3, 12/3/26, 3/12/2026 (in the browser's order)
      if ((m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?$/.exec(t))) {
        const [a, b] = [Number(m[1]), Number(m[2])];
        date = opts.dayFirst ?? dayFirst() ? { m: b, d: a } : { m: a, d: b };
        if (m[3]) date.y = fullYear(m[3]);
        strong = true; continue;
      }
      // dec 3, december 3rd 2026, 3 dec
      const mo = month(t);
      if (mo && dayNum(next)) { date = { m: mo, d: dayNum(next) }; i++; if (/^\d{4}$/.test(after)) { date.y = Number(after); i++; } strong = true; continue; }
      if (dayNum(t) && month(next)) { date = { m: month(next), d: dayNum(t) }; i++; if (/^\d{4}$/.test(after)) { date.y = Number(after); i++; } strong = true; continue; }
    }
    rest.push(t);
  }
  const restText = rest.join(" ");
  if (ago !== null) return time || date || weekday !== null ? null : { ms: now - ago, rest: restText, hasTime: true, hasSeconds: ago < 60_000, strong, future: false };
  if (!time && !date && weekday === null) return null;
  if (date && date.m && (date.m > 12 || date.d > new Date(Date.UTC(date.y ?? 2000, date.m, 0)).getUTCDate())) return null;

  const today = zonedParts(now, tz), { h, mi, s } = time ?? { h: 0, mi: 0, s: 0 };
  const at = (y: number, m: number, d: number) => { const u = new Date(Date.UTC(y, m - 1, d)); return zonedToUtc(u.getUTCFullYear(), u.getUTCMonth() + 1, u.getUTCDate(), h, mi, s, tz); };
  const daysBack = (n: number) => at(today.year, today.month, today.day - n);
  let ms: number;
  if (weekday !== null) {
    const dow = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay(), n = (dow - weekday + 7) % 7;
    ms = daysBack(n);
    if (ms > now) ms = daysBack(n + 7);
  } else if (date && !date.m) ms = daysBack(back);
  else if (date) {
    ms = at(date.y ?? today.year, date.m, date.d);
    if (ms > now && date.y === undefined) ms = at(today.year - 1, date.m, date.d);
  } else {
    ms = daysBack(0);
    if (ms > now) ms = daysBack(1);
  }
  return { ms, rest: restText, hasTime: !!time, hasSeconds, strong, future: ms > now };
}
