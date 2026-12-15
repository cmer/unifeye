"use client";
import { api } from "./api";

/**
 * One WebRTC (WHEP) connection to a camera stream, from the offer to the relay's answer. Opening it
 * is separate from showing it, so a connection can be opened before its player exists (`prepareLive`)
 * and a playing one can outlive its tile for a moment (`parkLive`), which is what makes opening a
 * camera from the wall feel instant.
 */
export interface LiveConn {
  pc: RTCPeerConnection;
  /** The WHEP session (`/api/media/live/whep/…`) for trickle and teardown. Null once released. */
  resource: string | null;
  /** `x-video-source` from the answer. */
  source: string | null;
  /** `performance.now()` when the answer was applied. */
  answeredAt: number;
  /** The kinds of address the browser found ("udp host", "tcp relay", …), for failure reports. */
  gathered: Set<string>;
  /** The kinds of address the relay offered in its answer. */
  offered: Set<string>;
}

/** "udp relay" from a candidate line: its protocol and type. */
export function candidateKind(candidate: string) {
  const f = candidate.replace(/^a=/, "").split(" ");
  const typ = f.indexOf("typ");
  return typ > 0 && f[2] ? `${f[2].toLowerCase()} ${f[typ + 1]}` : null;
}
const kindsIn = (sdp: string) => new Set(sdp.split(/\r?\n/).filter((l) => l.startsWith("a=candidate:")).map(candidateKind).filter((k): k is string => !!k));

/** Everything the connection carries, as one stream for a video element. */
export const streamOf = (pc: RTCPeerConnection) => new MediaStream(pc.getReceivers().map((r) => r.track));

/**
 * The browser's network addresses for the relay, in the WHEP trickle format (RFC 8840): the offer's
 * ICE login, then every media section of the offer in order, each with the candidates found for it.
 * All sections are listed, even without candidates, so a section's position matches the offer's.
 */
export function candidateFragment(offer: string, candidates: { candidate: string; sdpMid: string | null }[]) {
  const lines = offer.split(/\r?\n/);
  const ufrag = lines.find((l) => l.startsWith("a=ice-ufrag:")), pwd = lines.find((l) => l.startsWith("a=ice-pwd:"));
  let frag = `${ufrag}\r\n${pwd}\r\n`;
  let m: string | null = null;
  const flush = (mid: string | null) => {
    if (m === null) return;
    frag += `${m}\r\n`;
    if (mid !== null) frag += `a=mid:${mid}\r\n`;
    for (const c of candidates) if (c.sdpMid === mid) frag += `a=${c.candidate}\r\n`;
  };
  let mid: string | null = null;
  for (const l of lines) {
    if (l.startsWith("m=")) { flush(mid); m = l; mid = null; }
    else if (m !== null && l.startsWith("a=mid:")) mid = l.slice(6);
  }
  flush(mid);
  return frag;
}

/**
 * Opens a WebRTC connection: the offer goes out at once and the browser's network addresses follow
 * as it finds them (trickle ICE). Waiting for all of them before sending cost up to 1.5 s, and longer
 * when a relay is slow to answer. Throws the API's error when the server refuses.
 */
export async function openLive(cameraId: string, quality: "wall" | "focus", rtc: RTCConfiguration, signal?: AbortSignal): Promise<LiveConn> {
  const aborted = () => signal?.reason ?? new DOMException("Aborted", "AbortError");
  if (signal?.aborted) throw aborted();
  const pc = new RTCPeerConnection(rtc);
  try {
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "recvonly" });
    const found: { candidate: string; sdpMid: string | null }[] = [], gathered = new Set<string>();
    let conn: LiveConn | undefined = undefined; // set once the answer arrives; read by the candidate handler before then
    let offer = "", sending: Promise<unknown> = Promise.resolve(), queued = false;
    // Candidates come in bursts; one request per burst, in order.
    const send = () => {
      queued = false;
      if (!conn?.resource || !found.length) return;
      const path = conn.resource.replace(/^\/api/, ""), batch = found.splice(0);
      sending = sending.then(() => api(path, { method: "PATCH", raw: candidateFragment(offer, batch), type: "application/trickle-ice-sdpfrag", headers: { "if-match": "*" }, record: false })).catch(() => {});
    };
    const later = () => { if (!queued) { queued = true; setTimeout(send, 30); } };
    pc.onicecandidate = (e) => {
      const c = e.candidate;
      // Candidates already in the offer that was sent need not go again.
      if (!c?.candidate) return;
      const kind = candidateKind(c.candidate);
      if (kind) gathered.add(kind);
      if (offer.includes(c.candidate)) return;
      found.push({ candidate: c.candidate, sdpMid: c.sdpMid });
      if (conn) later();
    };
    await pc.setLocalDescription(await pc.createOffer());
    if (signal?.aborted) throw aborted();
    offer = pc.localDescription!.sdp;
    for (const k of kindsIn(offer)) gathered.add(k);
    let source: string | null = null;
    const ans = await api<{ sdp: string; location: string | null }>(`/media/live/${cameraId}/whep?q=${quality}`, { method: "POST", raw: offer, signal, onHeaders: (h) => { source = h.get("x-video-source"); } });
    conn = { pc, resource: ans.location, source, answeredAt: 0, gathered, offered: kindsIn(ans.sdp) };
    if (signal?.aborted) { releaseLive(conn); throw aborted(); }
    try { await pc.setRemoteDescription({ type: "answer", sdp: ans.sdp }); } catch (e) { releaseLive(conn); throw e; }
    if (signal?.aborted) { releaseLive(conn); throw aborted(); }
    conn.answeredAt = performance.now();
    send();
    return conn;
  } catch (e) {
    pc.close();
    throw e;
  }
}

/** Closes the connection and frees its stream on the server. Safe to call twice. */
export function releaseLive(conn: LiveConn) {
  conn.pc.close();
  const r = conn.resource;
  conn.resource = null;
  if (r) void api(r.replace(/^\/api/, ""), { method: "DELETE", keepalive: true }).catch(() => {});
}

// ---- Failure reports ----

let hiddenAt = -1;
if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => { if (document.hidden) hiddenAt = performance.now(); });
/** Whether the page was in the background at any point since `t` (`performance.now()`): phones pause it there. */
export const hiddenSince = (t: number) => (typeof document !== "undefined" && document.hidden) || hiddenAt >= t;

const REPORT_EVERY_MS = 60_000, REPORTS_AT_ONCE = 3;
let reports: number[] = [];

/**
 * Sends a failed WebRTC attempt to the server log (`POST /api/client-webrtc`), so a failure on
 * someone's phone can be looked into without their diagnostics window. A wall fails many tiles at
 * once, so only a few reports a minute go out.
 */
export function reportWebrtcFailure(r: { cameraId: string; quality: "wall" | "focus"; reason: string; conn?: LiveConn; pc?: RTCPeerConnection; startedAt?: number; detail?: string }) {
  const now = performance.now();
  reports = reports.filter((t) => now - t < REPORT_EVERY_MS);
  if (reports.length >= REPORTS_AT_ONCE) return;
  reports.push(now);
  const pc = r.conn?.pc ?? r.pc, since = r.conn?.answeredAt || r.startedAt;
  const net = (navigator as { connection?: { type?: string; effectiveType?: string; rtt?: number } }).connection;
  void api("/client-webrtc", {
    method: "POST", record: false, keepalive: true,
    body: {
      cameraId: r.cameraId, quality: r.quality, reason: r.reason, detail: r.detail,
      ice: pc?.iceConnectionState, connection: pc?.connectionState, gathering: pc?.iceGatheringState,
      waitedMs: since ? Math.round(now - since) : undefined, hidden: since ? hiddenSince(since) : undefined,
      gathered: r.conn ? [...r.conn.gathered].sort() : undefined, offered: r.conn ? [...r.conn.offered].sort() : undefined,
      network: net ? [net.type, net.effectiveType, net.rtt != null ? `${net.rtt} ms` : null].filter(Boolean).join(" ") : undefined,
      page: location.pathname, agent: navigator.userAgent,
    },
  }).catch(() => {});
}

// ---- Connections waiting for a player ----

const parked = new Map<string, { conn: Promise<LiveConn>; timer: ReturnType<typeof setTimeout>; abort?: () => void }>();
/** Remembers how to cancel an in-flight open if a player claims it and parks it back unused. */
const aborts = new WeakMap<Promise<LiveConn>, () => void>();
const keyOf = (cameraId: string, quality: "wall" | "focus") => `${cameraId}:${quality}`;
let hooked = false;

/** Releases a connection nobody claimed, cancelling any in-flight offer first. */
function drop(key: string) {
  const p = parked.get(key);
  if (!p) return;
  parked.delete(key);
  clearTimeout(p.timer);
  p.abort?.();
  void p.conn.then(releaseLive, () => {});
}

/**
 * Holds a connection for the player that is about to show this camera, releasing it after `ms` if
 * none takes it. A connection already waiting for the same stream is released first.
 */
export function parkLive(cameraId: string, quality: "wall" | "focus", conn: Promise<LiveConn>, ms: number, abort?: () => void) {
  if (!hooked && typeof window !== "undefined") {
    hooked = true;
    // Released on the way out too, like a tile's own stream.
    addEventListener("pagehide", (e) => { if (!e.persisted) for (const k of [...parked.keys()]) drop(k); });
  }
  const key = keyOf(cameraId, quality);
  drop(key);
  const cancel = abort ?? aborts.get(conn);
  if (cancel) aborts.set(conn, cancel);
  // A failed open has nothing to release; forget it so the player opens its own.
  conn.catch(() => { if (parked.get(key)?.conn === conn) { clearTimeout(parked.get(key)!.timer); parked.delete(key); } });
  parked.set(key, { conn, timer: setTimeout(() => drop(key), ms), abort: cancel });
}

/** Takes the connection waiting for this stream, if there is one. The caller now owns it. */
export function claimLive(cameraId: string, quality: "wall" | "focus"): Promise<LiveConn> | undefined {
  const key = keyOf(cameraId, quality), p = parked.get(key);
  if (!p) return undefined;
  parked.delete(key);
  clearTimeout(p.timer);
  return p.conn;
}

/** Whether a connection is waiting for this stream. */
export const isParked = (cameraId: string, quality: "wall" | "focus") => parked.has(keyOf(cameraId, quality));

/** Releases a waiting connection for this stream, if any. */
export const dropLive = (cameraId: string, quality: "wall" | "focus") => drop(keyOf(cameraId, quality));

/** Releases every waiting connection, or only those of one quality. */
export function dropParked(quality?: "wall" | "focus") {
  for (const k of [...parked.keys()]) if (!quality || k.endsWith(`:${quality}`)) drop(k);
}
