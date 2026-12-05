"use client";
import { Bell, Camera as CameraIcon, Clock, LayoutGrid, ListChecks, Search, ShieldCheck, Video } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useSidebar } from "@/components/ui/sidebar";
import { api, type Camera } from "./api";
import { useApp } from "./app";
import { parseWhen, rank, type When } from "./palette";
import { placeKey, useRecent } from "./recent";

const OPEN = "unifeye:palette";
/** Opens the palette from a button. The keyboard shortcut is ⌘K or Ctrl+K. */
export const openPalette = () => dispatchEvent(new Event(OPEN));
export const isMac = () => typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
/** How a shortcut reads on this computer: "⌘K" on a Mac, "Ctrl K" elsewhere. */
export const shortcutLabel = (key = "K") => (isMac() ? `⌘${key}` : `Ctrl ${key}`);

interface Entry { key: string; name: string; to: string; icon: React.ReactNode; hint?: string; dim?: boolean }
const NONE: string[] = [], MAX = 1e9;
interface Group { heading?: string; note?: string; items: Entry[] }

function label(w: When, tz: string) {
  const sameYear = new Date(w.ms).getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: sameYear ? undefined : "numeric", hour: "numeric", minute: "2-digit", second: w.hasSeconds ? "2-digit" : undefined, timeZone: tz }).format(w.ms);
}

/**
 * Quick switching: type part of a camera or view name and press Enter. A date or time typed along
 * with it ("front door yesterday 3pm", or just "9am") opens the recording at that moment instead;
 * on its own it rewinds the camera or wall already on screen.
 */
export function CommandPalette() {
  const { me, loc, nav, jump, tz } = useApp();
  const { isMobile, setOpenMobile, setPeek } = useSidebar();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  /** When the query last changed: "3pm" and "2h ago" are read against it. */
  const [now, setNow] = useState(0);
  const [cams, setCams] = useState<Camera[]>([]);
  const list = useRef<HTMLDivElement>(null);
  const fetched = useRef(false);
  // During a preview the cameras are the subject's; this browser's recent places are the administrator's.
  const stored = useRecent(me.user.id), recent = me.preview ? NONE : stored;

  useEffect(() => {
    const toggle = () => setOpen((o) => !o);
    const key = (e: KeyboardEvent) => { if (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) { e.preventDefault(); toggle(); } };
    addEventListener("keydown", key); addEventListener(OPEN, toggle);
    return () => { removeEventListener("keydown", key); removeEventListener(OPEN, toggle); };
  }, []);
  // Fetched once up front, so recent cameras are there on the first open, then afresh each time it opens: access may have changed.
  useEffect(() => {
    if (!open && fetched.current) return;
    fetched.current = true;
    let off = false;
    api<{ cameras: Camera[] }>("/cameras").then((r) => { if (!off) setCams(r.cameras.filter((c) => !c.missing)); }).catch(() => {});
    return () => { off = true; };
  }, [open, me.preview?.subject.id]);

  const groups = useMemo<Group[]>(() => {
    const views: Entry[] = [{ key: "all", name: "All cameras", to: "/?all", icon: <CameraIcon /> }, ...me.views.map((v) => ({ key: `v:${v.id}`, name: v.name, to: `/view/${v.id}`, icon: <LayoutGrid />, hint: `${v.count} camera${v.count === 1 ? "" : "s"}` }))];
    const cameras: Entry[] = cams.map((c) => ({ key: `c:${c.id}`, name: c.name, to: `/camera/${c.id}`, icon: <Video />, hint: c.online ? undefined : "Offline", dim: !c.online }));
    const pages: Entry[] = [{ key: "p:activity", name: "Activity", to: "/activity", icon: <Bell /> }, { key: "p:views", name: "Manage views", to: "/views", icon: <ListChecks /> }, ...(me.isAdmin ? [{ key: "p:admin", name: "Admin", to: "/admin", icon: <ShieldCheck /> }] : [])];
    // Recent places first among equally good matches.
    const age = new Map(recent.map((k, n) => [k, n])), newest = (a: Entry, b: Entry) => (age.get(a.key) ?? MAX) - (age.get(b.key) ?? MAX);
    if (q.trim()) { views.sort(newest); cameras.sort(newest); }
    const plain: Group[] = [{ heading: "Views", items: rank(views, q) }, { heading: "Cameras", items: rank(cameras, q) }, { heading: "Go to", items: rank(pages, q) }];
    if (!q.trim()) {
      // Leaving out the one on screen, so Enter goes back to the place before it.
      const byKey = new Map([...views, ...cameras].map((e) => [e.key, e])), current = placeKey(loc.path, loc.query, me.landing.viewId);
      const items = recent.filter((k) => k !== current).flatMap((k) => byKey.get(k) ?? []).slice(0, 5);
      return [{ heading: "Recent", items }, ...plain];
    }

    const w = q.trim() ? parseWhen(q, now, tz) : null;
    if (!w) return plain;
    const when = label(w, tz);
    if (w.future) return [{ heading: when, note: "That time hasn't happened yet.", items: [] }, ...plain];
    // Same place, other moment: the camera or wall on screen now.
    const seg = loc.path.split("/").filter(Boolean), here: Entry[] = [];
    if (!w.rest && seg[0] === "camera" && seg[1]) here.push({ key: `c:${seg[1]}`, name: cams.find((c) => c.id === seg[1])?.name ?? "This camera", to: `/camera/${seg[1]}?t=${w.ms}`, icon: <Clock /> });
    else if (!w.rest && (!seg.length || seg[0] === "view")) here.push({ key: seg[0] === "view" ? `v:${seg[1]}` : "all", name: seg[0] === "view" ? me.views.find((v) => v.id === seg[1])?.name ?? "This view" : "All cameras", to: `${loc.path === "/" ? "/?all&" : `${loc.path}?`}at=${w.ms}`, icon: <Clock /> });
    const timed = (e: Entry): Entry => ({ ...e, key: `t:${e.key}`, to: `${e.to}${e.to.includes("?") ? "&" : "?"}${e.key.startsWith("c:") ? "t" : "at"}=${w.ms}`, hint: e.dim ? e.hint : undefined });
    const atTime: Group = { heading: `At ${when}`, items: [...here.map((e) => ({ ...e, key: "here", hint: "On screen now" })), ...[...rank(views, w.rest), ...rank(cameras, w.rest)].filter((e) => e.key !== here[0]?.key).map(timed)] };
    // A short day name ("sun") may just be part of a name ("Sun room"): names come first then.
    return w.strong ? [atTime, ...plain] : [...plain, atTime];
  }, [q, now, cams, recent, me.views, me.isAdmin, me.landing.viewId, loc.path, loc.query, tz]);
  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const sel = Math.min(active, flat.length - 1);

  useEffect(() => { list.current?.querySelector(`[data-i="${sel}"]`)?.scrollIntoView({ block: "nearest" }); }, [sel]);

  const close = () => { setOpen(false); setQ(""); setActive(0); };
  const choose = (e: Entry | undefined) => {
    if (!e) return;
    close();
    if (/[?&](t|at)=/.test(e.to)) jump(e.to); else nav(e.to);
    if (isMobile) setOpenMobile(false);
    setPeek(false);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) { e.preventDefault(); setActive((sel + 1) % Math.max(flat.length, 1)); }
    else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) { e.preventDefault(); setActive((sel - 1 + flat.length) % Math.max(flat.length, 1)); }
    else if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); choose(flat[sel]); }
  };

  let i = 0;
  return (
    <Dialog open={open} onOpenChange={(o) => (o ? setOpen(true) : close())}>
      <DialogContent showCloseButton={false} className="top-[12vh] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-lg">
        <DialogTitle className="sr-only">Go to a camera or view</DialogTitle>
        <div className="flex items-center gap-2 border-b px-3">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input autoFocus value={q} onChange={(e) => { setQ(e.target.value); setNow(Date.now()); setActive(0); }} onKeyDown={onKey} placeholder="Find a camera or view, or type a time" aria-label="Find a camera or view, or type a time"
            role="combobox" aria-expanded aria-controls="palette-list" aria-activedescendant={flat[sel] ? `palette-${sel}` : undefined} autoComplete="off" autoCorrect="off" spellCheck={false}
            className="h-12 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground sm:text-sm" />
        </div>
        <div ref={list} id="palette-list" role="listbox" aria-label="Results" className="max-h-[min(60vh,26rem)] overflow-y-auto overscroll-contain p-1.5">
          {groups.map((g) => (g.items.length || g.note) ? (
            <div key={g.heading} role="group" aria-label={g.heading}>
              {g.heading && <div className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">{g.heading}</div>}
              {g.note && <div className="px-2 pb-2 text-sm text-muted-foreground">{g.note}</div>}
              {g.items.map((e) => {
                const n = i++;
                return (
                  <div key={e.key} id={`palette-${n}`} data-i={n} role="option" aria-selected={n === sel} onPointerMove={() => n !== sel && setActive(n)} onPointerDown={(ev) => ev.preventDefault()} onClick={() => choose(e)}
                    className={`flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-2 text-sm [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground ${n === sel ? "bg-accent text-accent-foreground" : ""} ${e.dim ? "text-muted-foreground" : ""}`}>
                    {e.icon}<span className="min-w-0 flex-1 truncate">{e.name}</span>{e.hint && <span className="shrink-0 text-xs text-muted-foreground">{e.hint}</span>}
                  </div>
                );
              })}
            </div>
          ) : null)}
          {!flat.length && !groups.some((g) => g.note) && <div className="px-2 py-6 text-center text-sm text-muted-foreground">No matches.</div>}
        </div>
        <div className="border-t bg-muted/50 px-3 py-2 text-xs text-muted-foreground">Try a name, a time like “yesterday 3pm”, or both.</div>
      </DialogContent>
    </Dialog>
  );
}
