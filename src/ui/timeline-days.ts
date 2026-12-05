"use client";
import { useEffect, useRef, useState } from "react";
import { dayBounds } from "./api";

/**
 * The calendar days a timeline needs loaded to show `[a, b]` beyond `covered` (what it loads itself),
 * as day starts, oldest first, leaving out anything before `floor` (the oldest recording) or after `now`.
 */
export function daysToLoad(a: number, b: number, covered: [number, number], floor: number, now: number, tz: string): number[] {
  const out: number[] = [];
  for (let d = dayBounds(Math.max(a, floor), tz)[0]; d < Math.min(b, now); ) {
    const [s, e] = dayBounds(d, tz);
    if (Math.max(s, a) < covered[0] || Math.min(e, b, now) > covered[1]) out.push(s);
    d = e;
  }
  return out;
}

/**
 * Loads, a calendar day at a time, what a slid timeline shows outside the stretch it loads itself (see
 * `daysToLoad`), and keeps each day once loaded. `key` names what is being loaded (a camera, a set of
 * cameras): when it changes, everything loaded is dropped. A day that fails to load is tried again the
 * next time it's needed. Returns the days loaded so far, by day start.
 */
export function useEarlierDays<T>(key: string, days: number[], load: (from: number, to: number, tz: string) => Promise<T>, tz: string): Record<number, T> {
  const [got, setGot] = useState<{ key: string; days: Record<number, T> }>({ key, days: {} });
  const asked = useRef<{ key: string; days: Set<number> }>({ key, days: new Set() });
  const want = days.join(",");
  useEffect(() => {
    if (asked.current.key !== key) asked.current = { key, days: new Set() };
    const mine = asked.current;
    for (const d of want ? want.split(",").map(Number) : []) {
      if (mine.days.has(d)) continue;
      mine.days.add(d);
      const end = dayBounds(d, tz)[1];
      load(d, Math.min(end, Date.now()), tz).then(
        (v) => setGot((g) => (g.key === key ? { key, days: { ...g.days, [d]: v } } : { key, days: { [d]: v } })),
        () => mine.days.delete(d),
      );
    }
    // `load` is a fresh function each render; what it loads is named by `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, want, tz]);
  return got.key === key ? got.days : {};
}
