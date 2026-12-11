import { createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { Agent, request, type Dispatcher } from "undici";
import { ProtectClient } from "unifi-protect";
import { log } from "../util";
import { readStamps } from "./playback-stream";
import { checkRtsp, withLogin } from "./rtsp-check";
import { NoRecordingError, ProtectUnavailableError, RecorderBusyError, type AdapterHealth, type CameraLogin, type DirectCheck, type EventQuery, type EventType, eventKinds, eventMatches, type LiveSource, type ProtectAdapter, type ProtectCamera, type ProtectEvent, type RecordingRanges, validZone } from "./types";

/**
 * The camera's own stream addresses, for cameras made by someone else (Protect adopts them over ONVIF
 * and keeps the address it reads from, without the login). Only plain RTSP addresses are used.
 */
function directUrls(config: unknown): { main: string; sub: string } | null {
  const t = (config as { thirdPartyCameraInfo?: { rtspUrl?: string | null; rtspUrlLQ?: string | null } | null }).thirdPartyCameraInfo;
  const ok = (u?: string | null) => typeof u === "string" && /^rtsp:\/\/[^/@\s]+\//i.test(u);
  if (!t || !ok(t.rtspUrl)) return null;
  return { main: t.rtspUrl!, sub: ok(t.rtspUrlLQ) ? t.rtspUrlLQ! : t.rtspUrl! };
}

interface RawEvent { id: string; type: string; start: number; end?: number | null; camera?: string; cameraId?: string; smartDetectTypes?: string[]; /** `e-<event id>` on current recorders; older ones sent `thumbnailId`. */ thumbnail?: string | null; thumbnailId?: string | null; modelKey?: string }
/** How long a GOP runs past its keyframe at most, and how late the recorder stamps high-resolution footage at most. */
const GOP_TAIL_MS = 5000, HIGH_LATE_MS = 34_000;
/**
 * What the recorder calls each detection, keyed loosely: lower case, letters only, without the
 * `alrm` prefix sound types carry (`alrmSmoke` and `smoke` both read as a smoke alarm). The object
 * names are in the library's types; the sound names are not, and are unconfirmed on a real recorder.
 */
const DETECTED: Record<string, EventType[]> = {
  person: ["person"], vehicle: ["vehicle"], package: ["package"], animal: ["animal"], face: ["face"], licenseplate: ["licensePlate"],
  smoke: ["smokeAlarm"], cmonx: ["coAlarm"], co: ["coAlarm"], smokecmonx: ["smokeAlarm", "coAlarm"], siren: ["siren"],
  glassbreak: ["glassBreak"], burglar: ["burglarAlarm"], babycry: ["babyCry"], bark: ["bark"], speak: ["speech"], speech: ["speech"], carhorn: ["carHorn"],
};
const unknownLogged = new Set<string>();
/** Unifeye's types for the recorder's detection names. Unknown names are logged once each, so they can be added. */
function detected(names: unknown): EventType[] {
  if (!Array.isArray(names)) return [];
  return names.flatMap((n) => {
    if (typeof n !== "string") return [];
    const hit = DETECTED[n.toLowerCase().replace(/^alrm/, "").replace(/[^a-z]/g, "")];
    if (!hit && n.length <= 64 && unknownLogged.size < 100 && !unknownLogged.has(n)) { unknownLogged.add(n); log("info", "recorder reported a detection Unifeye does not know", { detection: n }); }
    return hit ?? [];
  });
}

/**
 * UniFi Protect through the `unifi-protect` library (v5), using a dedicated local Protect account.
 *
 * READ-ONLY BY CONSTRUCTION: this file issues GET requests only (plus the sign-in POST below) and
 * never calls the library's mutating methods (`update`, `reboot`, `unlock`, talkback, ...). Use a
 * view-only Protect role as defence in depth.
 *
 * What the library covers: login/relogin, bootstrap, camera state, live snapshots, realtime packets.
 * What it does not: historical events, thumbnails and recorded video. Those use Protect's private
 * HTTP API through the library's authenticated transport. They are not officially documented and
 * MUST be verified against the target UNVR/Protect version before the integration is called complete:
 *   GET /proxy/protect/api/events?start&end&limit&orderDirection&types
 *   GET /proxy/protect/api/events/{id}  and  /events/{id}/thumbnail
 *   GET /proxy/protect/api/video/export?camera&start&end&channel        (MP4, approximate to a few seconds)
 *   GET /proxy/protect/api/cameras/{id}/recording-snapshot?ts&w
 * Video export is streamed straight to disk over a second session of the same account (the
 * library's transport buffers whole bodies in memory, which a clip of an hour or more cannot afford).
 * That session signs in the way the library does: GET / for a CSRF token, then POST /api/auth/login.
 * Known limits: no endpoint for recording gaps is known, so availability is reported as outer
 * bounds only; live video needs an RTSP stream that is already enabled on the camera, because
 * enabling one would be a write.
 */
const STILL_MISSES = 3, STILL_SKIP_MS = 30 * 60_000;

export class UnifiProtectAdapter implements ProtectAdapter {
  readonly mode = "real" as const;
  private client?: ProtectClient;
  private listeners = new Set<(e: ProtectEvent) => void>();
  private seen = new Set<string>();
  private abort = new AbortController();
  private state: AdapterHealth["state"] = "connecting";
  private lastOkAt: number | null = null;
  private lastError: string | null = null;
  private connecting?: Promise<void>;
  /** Connection pool and session headers for streamed exports (see `exportClip`). */
  private dl?: Dispatcher;
  private dlAuth?: Promise<Record<string, string>>;
  /**
   * Stills from recordings, per camera. Protect 7.3 answers "Recording not found" for most third-party
   * cameras even where a recording exists (2026-11-17: 37 of 42, though a short export of the same
   * moment works). A camera that has never given a still is skipped for `STILL_SKIP_MS` after
   * `STILL_MISSES` misses in a row, then tried once more. One that has given a still is never skipped,
   * so gaps in its recording do not turn its previews off.
   */
  private stills = new Map<string, { ok: boolean; misses: number; until: number }>();

  constructor(readonly nvrId: string, private o: { host: string; username: string; password: string; verifyTls: boolean; rtspsFingerprint?: string; /** Tests only: replaces the export connection pool. */ exportDispatcher?: Dispatcher }) {}

  private base() { return `https://${this.o.host}/proxy/protect/api`; }
  private ok() { this.state = "connected"; this.lastOkAt = Date.now(); this.lastError = null; }
  private failed(e: unknown) { this.state = "down"; this.lastError = (e as Error)?.message?.slice(0, 200) ?? "error"; }

  async connect(): Promise<void> {
    if (this.client) return;
    this.connecting ??= (async () => {
      try {
        // TLS is verified unless explicitly disabled for development. Trust the UNVR's certificate
        // with NODE_EXTRA_CA_CERTS; never disable verification process-wide.
        this.client = await ProtectClient.connect({ host: this.o.host, username: this.o.username, password: this.o.password, verifyTls: this.o.verifyTls, signal: this.abort.signal });
        this.ok();
        void this.pump();
      } catch (e) {
        this.failed(e);
        throw new ProtectUnavailableError(this.lastError ?? "connect failed");
      } finally {
        this.connecting = undefined;
      }
    })();
    return this.connecting;
  }
  async close() {
    this.abort.abort();
    const c = this.client as unknown as { [Symbol.asyncDispose]?: () => Promise<void> } | undefined;
    this.client = undefined;
    await c?.[Symbol.asyncDispose]?.().catch(() => {});
    const dl = this.dl;
    this.dl = undefined; this.dlAuth = undefined;
    if (dl !== this.o.exportDispatcher) await dl?.close().catch(() => {});
  }
  health(): AdapterHealth {
    const nvr = this.client?.nvr as unknown as { config?: { version?: string } } | undefined;
    return { mode: "real", state: this.state, lastOkAt: this.lastOkAt, lastError: this.lastError, protectVersion: nvr?.config?.version ?? null };
  }

  timeZone(): string | null {
    const tz = (this.client?.nvr as unknown as { config?: { timezone?: unknown } } | undefined)?.config?.timezone;
    return validZone(tz);
  }

  /** Realtime packets -> events. Restarts with backoff; ids are de-duplicated across reconnects. */
  private async pump() {
    let delay = 1000;
    while (!this.abort.signal.aborted) {
      try {
        if (!this.client) await this.connect();
        for await (const pkt of this.client!.rawPackets({ signal: this.abort.signal })) {
          this.ok();
          delay = 1000;
          const h = (pkt as { header?: { action?: string; modelKey?: string } }).header;
          if (h?.modelKey === "camera" && h.action === "update") {
            const id = (h as { id?: string }).id, rec = (pkt as { payload?: { isRecording?: unknown } }).payload?.isRecording;
            if (id && typeof rec === "boolean") this.recording.set(id, rec);
            continue;
          }
          if (h?.modelKey !== "event" || h.action !== "add") continue;
          const e = this.map((pkt as { payload: RawEvent }).payload);
          if (!e || this.seen.has(e.id)) continue;
          this.seen.add(e.id);
          if (this.seen.size > 5000) this.seen = new Set([...this.seen].slice(-2500));
          for (const l of this.listeners) l(e);
        }
      } catch (e) {
        if (this.abort.signal.aborted) return;
        this.recording.clear(); // updates were missed; fall back to the library's state until new ones arrive
        this.failed(e);
        log("warn", "protect event stream interrupted; retrying", { error: e, delayMs: delay });
      }
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 30_000);
    }
  }

  private async c(): Promise<ProtectClient> {
    if (!this.client) await this.connect();
    return this.client!;
  }
  private async get(path: string, opts: { signal?: AbortSignal; timeout?: number } = {}) {
    const c = await this.c();
    try {
      const r = await c.transport.send(this.base() + path, { method: "GET", signal: opts.signal, timeout: opts.timeout ?? 15_000 });
      this.ok();
      return r;
    } catch (e) {
      if (!opts.signal?.aborted) this.failed(e);
      throw new ProtectUnavailableError((e as Error).message);
    }
  }
  private map(r: RawEvent | undefined): ProtectEvent | null {
    const cam = r?.camera ?? r?.cameraId;
    if (!r?.id || !cam || typeof r.start !== "number") return null;
    const found = detected(r.smartDetectTypes), types: EventType[] =
      r.type === "motion" ? ["motion"]
      : r.type === "ring" ? ["ring"]
      : r.type === "smartAudioDetect" ? (found.length ? found : ["audio"])
      : r.type === "smartDetectLoiterZone" ? [...found, "loiter"]
      : r.type?.startsWith("smartDetect") ? found
      : [];
    return { id: r.id, protectCameraId: cam, ...eventKinds(types), startMs: r.start, endMs: r.end ?? null, hasThumbnail: !!(r.thumbnail ?? r.thumbnailId) && r.end != null };
  }

  /** Realtime `isRecording` updates seen since the stream last connected, by Protect camera id. */
  private recording = new Map<string, boolean>();
  async recordingNow(): Promise<string[]> {
    const c = await this.c();
    return c.cameras.filter((cam) => { const cfg = cam.config as unknown as { id: string; isRecording?: boolean }; return cam.isOnline && (this.recording.get(cfg.id) ?? cfg.isRecording === true); }).map((cam) => (cam.config as unknown as { id: string }).id);
  }

  async listCameras(): Promise<ProtectCamera[]> {
    const c = await this.c();
    // Only cameras adopted by this recorder. One that is merely visible on the network, or adopted by
    // another NVR, is not a camera anyone can watch here; leaving it out of the inventory hides it.
    const adopted = (cam: (typeof c.cameras)[number]) => { const cfg = cam.config as unknown as { isAdopted?: boolean; isAdoptedByOther?: boolean }; return cfg.isAdopted === true && cfg.isAdoptedByOther !== true; };
    return c.cameras.filter(adopted).map((cam) => {
      const cfg = cam.config as unknown as { id: string; name?: string; type?: string; marketName?: string; channels?: { id: number; width: number; height: number; isRtspEnabled?: boolean; rtspAlias?: string }[]; featureFlags?: { smartDetectTypes?: string[]; smartDetectAudioTypes?: string[]; isDoorbell?: boolean }; smartDetectLoiterZones?: unknown[]; stats?: { video?: { recordingStart?: number | null; recordingEnd?: number | null } }; videoCodec?: string; thirdPartyCameraInfo?: { rtspUrl?: string } | null };
      const q = ["high", "medium", "low"] as const;
      const sounds = cfg.featureFlags?.smartDetectAudioTypes ?? [];
      const types: EventType[] = [...new Set<EventType>(["motion", ...detected(cfg.featureFlags?.smartDetectTypes), ...detected(sounds), ...(sounds.length ? ["audio" as const] : [])])];
      if (cfg.featureFlags?.isDoorbell) types.push("ring");
      if (cfg.smartDetectLoiterZones?.length) types.push("loiter");
      return {
        protectId: cfg.id, name: cam.name, online: cam.isOnline, model: cfg.marketName ?? cfg.type, eventTypes: types,
        streams: (cfg.channels ?? []).filter((ch) => ch.isRtspEnabled && ch.rtspAlias && q[ch.id]).map((ch) => ({ quality: q[ch.id], width: ch.width, height: ch.height, codec: cfg.videoCodec })),
        recordingStartMs: cfg.stats?.video?.recordingStart ?? undefined, recordingEndMs: cfg.stats?.video?.recordingEnd ?? undefined,
        ...(directUrls(cfg) ? { direct: true } : {}),
      };
    });
  }

  async snapshot(id: string, opts: { width?: number; atMs?: number; signal?: AbortSignal } = {}): Promise<Buffer> {
    const w = Math.min(Math.max(opts.width ?? 640, 160), 1920), h = Math.round((w * 9) / 16);
    if (opts.atMs != null) {
      const st = this.stills.get(id) ?? { ok: false, misses: 0, until: 0 };
      if (Date.now() < st.until) throw new NoRecordingError();
      const r = await this.get(`/cameras/${encodeURIComponent(id)}/recording-snapshot?ts=${Math.floor(opts.atMs)}&w=${w}&h=${h}`, { signal: opts.signal });
      if (r.statusCode !== 200 || !r.body.length) {
        st.misses++;
        if (!st.ok && st.misses >= STILL_MISSES) st.until = Date.now() + STILL_SKIP_MS;
        this.stills.set(id, st);
        throw new NoRecordingError();
      }
      this.stills.set(id, { ok: true, misses: 0, until: 0 });
      return r.body;
    }
    const cam = (await this.c()).camera(id);
    if (!cam) throw new Error("unknown camera");
    return cam.snapshot({ width: w, height: h, signal: opts.signal });
  }

  async liveSource(id: string, quality: "wall" | "focus"): Promise<LiveSource | null> {
    const c = await this.c(), cam = c.camera(id);
    if (!cam?.isOnline) return null;
    const cfg = cam.config as unknown as { channels?: { id: number; isRtspEnabled?: boolean; rtspAlias?: string }[]; featureFlags?: { hasMic?: boolean } };
    const chans = (cfg.channels ?? []).filter((ch) => ch.isRtspEnabled && ch.rtspAlias);
    // Wall tiles take the smallest enabled stream, the focused player the largest. Never enables a stream.
    const pick = [...chans].sort((a, b) => (quality === "focus" ? a.id - b.id : b.id - a.id))[0];
    if (!pick) return null;
    const port = (c.nvr as unknown as { config?: { ports?: { rtsps?: number } } }).config?.ports?.rtsps ?? 7441;
    const host = this.o.host.replace(/:\d+$/, "");
    // Protect's audio timestamps run 16 to 48 times too slow, which browsers' jitter buffers discard
    // after the first few packets (a moment of garbled sound, then silence). See LiveSource.
    return { kind: "rtsp", url: `rtsps://${host}:${port}/${pick.rtspAlias}?enableSrtp`, tlsFingerprint: this.o.rtspsFingerprint, retimeAudio: cfg.featureFlags?.hasMic !== false };
  }

  async directSource(id: string, quality: "wall" | "focus", login: CameraLogin): Promise<LiveSource | null> {
    const cam = (await this.c()).camera(id);
    const urls = cam?.isOnline ? directUrls(cam.config) : null;
    if (!urls) return null;
    // The camera's own sound has ordinary timestamps but may be AAC, which WebRTC cannot play, so it is
    // still re-encoded to AAC and Opus. The video is passed through.
    return { kind: "rtsp", url: withLogin(quality === "wall" ? urls.sub : urls.main, login), retimeAudio: true };
  }

  async checkDirect(id: string, login: CameraLogin): Promise<DirectCheck> {
    const cam = (await this.c()).camera(id);
    const urls = cam ? directUrls(cam.config) : null;
    if (!urls) return { ok: false, reason: "unsupported" };
    const main = await checkRtsp(urls.main, login);
    if (!main.ok || urls.sub === urls.main) return main;
    return checkRtsp(urls.sub, login);
  }

  private rangeCache = new Map<string, { at: number; r: Promise<RecordingRanges> }>();
  /**
   * Where the recorder holds footage, from its segment lists for both channels joined. The lists
   * leave out gaps shorter than about 20 s, and the high channel's times run late by up to about half
   * a minute (see `placement/stamped.ts`), so its segments are taken to start that much earlier: a
   * gap listed here is one where neither channel has anything. Without the lists, only the outer
   * limits are known. Answers are kept for a minute, since the timeline and the wall ask often.
   * The camera's `recordingEnd` is not one of those limits: the recorder can leave it hours or days
   * behind while it goes on recording, and cutting the lists off there hid footage that plays.
   */
  async recordingRanges(id: string, fromMs: number, toMs: number): Promise<RecordingRanges> {
    const cam = (await this.listCameras()).find((x) => x.protectId === id);
    const a = Math.max(fromMs, cam?.recordingStartMs ?? Infinity), b = Math.min(toMs, Date.now());
    const bounds: RecordingRanges = { ranges: a < b ? [[a, b]] : [], precision: "bounds" };
    if (!(a < b)) return bounds;
    const key = `${id}:${Math.floor(a / 60_000)}:${Math.floor(b / 60_000)}`, hit = this.rangeCache.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.r;
    const r = (async (): Promise<RecordingRanges> => {
      const [low, high] = await Promise.all([this.recordedSegments(id, a, b, "wall"), this.recordedSegments(id, a, b, "focus")]);
      if (!low || !high || !(low.length + high.length)) return bounds;
      // A segment ends on its last keyframe, whose GOP runs on for a few seconds.
      const all = [...low.map(([s, e]) => [s, e + GOP_TAIL_MS]), ...high.map(([s, e]) => [s - HIGH_LATE_MS, e + GOP_TAIL_MS])].sort((x, y) => x[0] - y[0]);
      const ranges: [number, number][] = [];
      for (const [s0, e0] of all) {
        const s = Math.max(a, s0), e = Math.min(b, e0), p = ranges[ranges.length - 1];
        if (e <= s) continue;
        if (p && s <= p[1]) p[1] = Math.max(p[1], e); else ranges.push([s, e]);
      }
      // What was recorded in the last few minutes may not be listed yet.
      const fresh = Math.max(a, b - 5 * 60_000), last = ranges[ranges.length - 1];
      if (b > Date.now() - 60_000) { if (last && last[1] >= fresh) last[1] = b; else ranges.push([fresh, b]); }
      return { ranges, precision: "exact" };
    })().catch(() => bounds);
    this.rangeCache.set(key, { at: Date.now(), r });
    if (this.rangeCache.size > 200) for (const [k, v] of this.rangeCache) if (Date.now() - v.at >= 60_000) this.rangeCache.delete(k);
    return r;
  }

  isAdaptive(id: string): boolean | null {
    const mode = (this.client?.camera(id)?.config as { recordingSettings?: { mode?: string } } | undefined)?.recordingSettings?.mode;
    return typeof mode === "string" ? mode === "adaptive" : null;
  }

  /**
   * Protect's own player asks for this list (`playback-history`); it is not part of the published
   * API, so any failure or odd answer gives null and callers carry on without it. A narrow query only
   * lists segments that start inside it, so this asks from 30 minutes earlier.
   */
  async recordedSegments(id: string, fromMs: number, toMs: number, quality: "wall" | "focus", signal?: AbortSignal): Promise<[number, number][] | null> {
    try {
      const r = await this.get(`/cameras/${encodeURIComponent(id)}/playback-history?start=${Math.floor(fromMs - 30 * 60_000)}&end=${Math.ceil(toMs)}&resolution=${quality === "focus" ? 0 : 2}`, { signal, timeout: 10_000 });
      // Logged with the reason, so that a stretch placed without its lists can be explained later.
      if (r.statusCode !== 200) { log("warn", "the recorder gave no segment list", { id, quality, status: r.statusCode }); return null; }
      const rows = r.json<{ start?: unknown; end?: unknown }[]>();
      if (!Array.isArray(rows)) { log("warn", "the recorder gave no segment list", { id, quality, answer: typeof rows }); return null; }
      return rows.filter((x) => typeof x?.start === "number" && typeof x.end === "number" && x.end >= x.start).map((x) => [x.start as number, x.end as number]);
    } catch (e) {
      if (signal?.aborted) throw e;
      log("warn", "the recorder gave no segment list", { id, quality, error: e });
      return null;
    }
  }

  /**
   * Protect's playback stream names each GOP's time (`playback-stream.ts`); like `playback-history` it
   * is not part of the published API, so any failure gives null. A stamp outside the stretch asked for
   * (but for the lead, which may come from long before) means the stream is not what this expects.
   */
  async recordedStamps(id: string, startMs: number, endMs: number, quality: "wall" | "focus", signal?: AbortSignal): Promise<number[] | null> {
    const url = `wss://${this.o.host}/proxy/protect/ws/playback?camera=${encodeURIComponent(id)}&channel=${quality === "focus" ? 0 : 2}&end=${Math.floor(endMs)}&format=FMP4&lens=0&start=${Math.floor(startMs)}`;
    try {
      const stamps = await readStamps(url, { headers: await this.exportAuth(), dispatcher: this.exportAgent(), signal });
      if (stamps?.some((t, k) => !(t < endMs + 60_000) || (k > 0 && t < startMs - 60_000))) { log("warn", "the recorder's playback stream gave times outside the stretch asked for; ignoring them", { id, startMs }); return null; }
      return stamps;
    } catch (e) {
      if (signal?.aborted) throw e;
      return null;
    }
  }

  /**
   * Streams Protect's MP4 export to `destPath` without holding it in memory. A long clip can take
   * minutes before Protect sends the first byte, so the wait for headers is generous; a stalled body
   * fails after two minutes of silence. A 401 signs in again once. A server error, timeout or "too
   * many requests" throws RecorderBusyError; any other refusal, or an empty clip, NoRecordingError.
   */
  async exportClip(id: string, startMs: number, endMs: number, destPath: string, opts: { quality?: "wall" | "focus"; signal?: AbortSignal } = {}) {
    const channel = opts.quality === "focus" ? 0 : 2;
    const url = `${this.base()}/video/export?camera=${encodeURIComponent(id)}&start=${Math.floor(startMs)}&end=${Math.floor(endMs)}&channel=${channel}`;
    for (let attempt = 0; ; attempt++) {
      try {
        const auth = await this.exportAuth();
        const r = await request(url, { dispatcher: this.exportAgent(), headers: auth, signal: opts.signal });
        if (r.statusCode === 401 && attempt === 0) { await r.body.dump(); this.dlAuth = undefined; continue; }
        // A server error, timeout or "too many requests" is the recorder struggling (it builds whole
        // exports at once, and a long clip asks for several), not a sign that nothing was recorded.
        if (r.statusCode !== 200) { await r.body.dump(); throw r.statusCode === 408 || r.statusCode === 429 || r.statusCode >= 500 ? new RecorderBusyError(r.statusCode) : new NoRecordingError(); }
        await pipeline(r.body, createWriteStream(destPath, { mode: 0o600 }), { signal: opts.signal });
        if ((await stat(destPath)).size < 1024) throw new NoRecordingError();
        this.ok();
        return;
      } catch (e) {
        if (e instanceof NoRecordingError || e instanceof RecorderBusyError || opts.signal?.aborted) throw e;
        this.failed(e);
        throw new ProtectUnavailableError((e as Error).message);
      }
    }
  }
  private exportAgent() {
    // Same TLS rule as the library: verified unless disabled for development; trust the UNVR with NODE_EXTRA_CA_CERTS.
    return (this.dl ??= this.o.exportDispatcher ?? new Agent({ connect: { rejectUnauthorized: this.o.verifyTls }, headersTimeout: 15 * 60_000, bodyTimeout: 120_000 }));
  }
  /** Session headers for exports, shared by concurrent callers; a failed sign-in is forgotten so the next export tries again. */
  private exportAuth() {
    return (this.dlAuth ??= this.signIn().catch((e) => { this.dlAuth = undefined; throw e; }));
  }
  private async signIn(): Promise<Record<string, string>> {
    const origin = `https://${this.o.host}`, d = this.exportAgent(), one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
    const signal = AbortSignal.timeout(30_000);
    const root = await request(origin, { dispatcher: d, signal });
    await root.body.dump();
    const token = root.statusCode === 200 ? one(root.headers["x-csrf-token"]) : undefined;
    const r = await request(`${origin}/api/auth/login`, {
      method: "POST", dispatcher: d, signal,
      headers: { "content-type": "application/json", ...(token ? { "x-csrf-token": token } : {}) },
      body: JSON.stringify({ username: this.o.username, password: this.o.password, rememberMe: true, token: "" }),
    });
    await r.body.dump();
    const sc = r.headers["set-cookie"], cookies = Array.isArray(sc) ? sc : sc ? [sc] : [];
    const csrf = one(r.headers["x-updated-csrf-token"]) ?? one(r.headers["x-csrf-token"]), cookie = cookies.find((c) => c.startsWith("TOKEN=")) ?? cookies[0];
    if (r.statusCode !== 200 || !csrf || !cookie) throw new ProtectUnavailableError(`export sign-in failed (${r.statusCode})`);
    return { cookie: cookie.split(";")[0], "x-csrf-token": csrf };
  }

  /** Set when the recorder refused the `cameras` filter; from then on events are filtered here only. */
  private noCameraFilter = false;
  /** Set when the recorder refused to list lingering events; from then on they are not asked for. */
  private noLoiter = false;
  async listEvents(q: EventQuery): Promise<ProtectEvent[]> {
    const ids = new Set(q.protectCameraIds), out: ProtectEvent[] = [], seen = new Set<string>();
    // Ask for the requested cameras only, so a busy recorder's other cameras don't use up the page
    // budget. Results are still filtered here, in case a recorder ignores the filter.
    const filter = [...ids].map((id) => `&cameras=${encodeURIComponent(id)}`).join("");
    let end = q.toMs;
    // Page newest-first until enough authorized events are collected or the window is exhausted.
    for (let page = 0; page < Math.ceil(q.limit / 100) + 10 && out.length < q.limit; page++) {
      const path = `/events?start=${Math.floor(q.fromMs)}&end=${Math.floor(end)}&limit=100&orderDirection=DESC&types=motion&types=ring&types=smartDetectZone&types=smartDetectLine&types=smartAudioDetect`;
      // A recorder that refuses lingering events or the camera filter answers 400. Try without each
      // in turn, then without both, and remember what it refused so the next query asks right away.
      const loiter = !this.noLoiter, cams = !this.noCameraFilter && ids.size <= 50;
      const tries = [[loiter, cams], [false, cams], [loiter, false], [false, false]].filter(([l, c], i, all) => all.findIndex(([l2, c2]) => l2 === l && c2 === c) === i);
      let r!: Awaited<ReturnType<UnifiProtectAdapter["get"]>>;
      for (const [l, c] of tries) {
        r = await this.get(path + (l ? "&types=smartDetectLoiterZone" : "") + (c ? filter : ""));
        if (r.statusCode === 400) continue;
        if (loiter && !l) { this.noLoiter = true; log("warn", "recorder refused lingering events; leaving them out"); }
        if (cams && !c) { this.noCameraFilter = true; log("warn", "recorder refused the camera filter on events; filtering locally"); }
        break;
      }
      if (r.statusCode !== 200) throw new ProtectUnavailableError(`events query failed (${r.statusCode})`);
      const rows = r.json<RawEvent[]>();
      if (!Array.isArray(rows) || !rows.length) break;
      for (const raw of rows) {
        const e = this.map(raw);
        if (e && ids.has(e.protectCameraId) && eventMatches(e.types, q.types) && !seen.has(e.id)) { seen.add(e.id); out.push(e); }
      }
      const oldest = Math.min(...rows.map((x) => x.start));
      if (rows.length < 100 || oldest <= q.fromMs || oldest >= end) break;
      end = oldest;
    }
    return out.sort((a, b) => b.startMs - a.startMs).slice(0, q.limit);
  }
  async getEvent(id: string): Promise<ProtectEvent | null> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
    const r = await this.get(`/events/${id}`);
    return r.statusCode === 200 ? this.map(r.json<RawEvent>()) : null;
  }
  async eventThumbnail(id: string, signal?: AbortSignal): Promise<Buffer | null> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
    const r = await this.get(`/events/${id}/thumbnail?w=480`, { signal });
    return r.statusCode === 200 && r.body.length ? r.body : null;
  }
  subscribeEvents(cb: (e: ProtectEvent) => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
}
