"use client";
import { useSyncExternalStore } from "react";

/**
 * The cameras and views a person opened last, newest first, for the command palette. Kept in this
 * browser only, per person, as keys: `c:<cameraId>`, `v:<viewId>` or `all`. Whether they may still
 * see each one is decided when the palette shows them, against what the server lists now.
 */

const MAX = 8, EVENT = "unifeye:recent", PREFIX = "unifeye.recent.";
const EMPTY: string[] = [];

/** The key for the camera or view at this address, or null for any other page. `/` is All cameras unless it is about to open the person's landing view. */
export function placeKey(path: string, query: URLSearchParams, landingViewId: string | null): string | null {
  const seg = path.split("/").filter(Boolean);
  if (seg[0] === "camera" && seg[1] && !seg[2]) return `c:${seg[1]}`;
  if (seg[0] === "view" && seg[1] && !seg[2]) return `v:${seg[1]}`;
  if (!seg.length && (query.has("all") || !landingViewId)) return "all";
  return null;
}

/** `key` moved to the front, without repeats, at most `max` long. */
export const bump = (list: readonly string[], key: string, max = MAX) => [key, ...list.filter((k) => k !== key)].slice(0, max);

let cache: { user: string; list: string[] } | null = null;
function read(user: string): string[] {
  if (cache?.user === user) return cache.list;
  let list: string[] = [];
  try {
    const v: unknown = JSON.parse(localStorage.getItem(PREFIX + user) ?? "[]");
    if (Array.isArray(v)) list = v.filter((x): x is string => typeof x === "string").slice(0, MAX);
  } catch { /* unreadable or blocked: start empty */ }
  cache = { user, list };
  return list;
}

export function rememberPlace(user: string, key: string) {
  const list = read(user);
  if (list[0] === key) return;
  cache = { user, list: bump(list, key) };
  try { localStorage.setItem(PREFIX + user, JSON.stringify(cache.list)); } catch { /* private mode: kept for this visit only */ }
  dispatchEvent(new Event(EVENT));
}

function subscribe(cb: () => void) {
  const other = (e: StorageEvent) => { if (e.key?.startsWith(PREFIX)) { cache = null; cb(); } }; // another tab
  addEventListener(EVENT, cb); addEventListener("storage", other);
  return () => { removeEventListener(EVENT, cb); removeEventListener("storage", other); };
}
export const useRecent = (user: string) => useSyncExternalStore(subscribe, () => read(user), () => EMPTY);
