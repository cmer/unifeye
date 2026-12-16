import { createHash } from "node:crypto";
import { config } from "../config";
import type { LiveSource } from "../protect/types";
import { log, safeEqual } from "../util";
import { RelayUnavailable, type HlsFile, type HlsReader, type ReaderKind, type ReaderRequest, type Relay, type WhepAnswer } from "./relay";

export const MTX_API_USER = "unifeye-api";
export const MTX_PUBLISH_USER = "unifeye-publisher";
/** Suffix of the internal path a retimed stream is pulled into. Only the retiming FFmpeg reads it. */
export const SRC_SUFFIX = "_src";

/** What MediaMTX sends its HTTP auth hook (`authHTTPAddress`) for every publish, read and API action. */
export interface HookBody { user?: string; password?: string; token?: string; ip?: string; action?: string; path?: string; protocol?: string; id?: string; query?: string }

const isInternal = (ip = "") => /^(127\.|::1$|::ffff:127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|fd|fc)/.test(ip);

/**
 * Answers MediaMTX's auth hook. `secret` is the one in the hook URL. MediaMTX's own traffic is
 * decided here: its control API (`MTX_API_USER`), and the FFmpeg it runs (`MTX_PUBLISH_USER`, from
 * a loopback or private-network address, since MediaMTX may sit on a container network), which may
 * publish a camera path and read only the internal `_src` path over RTSP. A viewer reading over WebRTC or HLS is handed to `admit` in relay-neutral terms. Everything
 * else (other RTSP readers, RTMP, SRT, playback, metrics) is refused.
 */
export function authorizeHook(secret: string | null, b: HookBody, admit: (r: ReaderRequest) => boolean): boolean {
  const c = config();
  if (!c.MEDIAMTX_HOOK_SECRET || !secret || !safeEqual(secret, c.MEDIAMTX_HOOK_SECRET)) return false;
  const api = c.MEDIAMTX_API_SECRET ?? "";
  if (b.action === "api") return b.user === MTX_API_USER && !!api && safeEqual(b.password ?? "", api);
  const relay = b.user === MTX_PUBLISH_USER && !!api && safeEqual(b.password ?? "", api) && isInternal(b.ip);
  // The relay's own FFmpeg: the mock test streams, and real cameras whose audio is retimed.
  if (b.action === "publish") return relay && !(b.path ?? "").endsWith(SRC_SUFFIX);
  // That FFmpeg reads the camera from the internal `_src` path over RTSP. Nobody else reads RTSP.
  if (b.action === "read" && b.protocol === "rtsp") return relay && (b.path ?? "").endsWith(SRC_SUFFIX);
  if (b.action !== "read" || (b.protocol !== "webrtc" && b.protocol !== "hls") || !b.id || !b.path) return false;
  // Browsers send the ticket as a Bearer token; MediaMTX passes it as `token`, or as `password` for basic auth.
  return admit({ kind: b.protocol, stream: b.path, ticket: b.token || b.password || "", id: b.id });
}

/**
 * How long a stream stays open after its last viewer leaves. Starting one from cold takes a few
 * seconds (the recorder, then the sound FFmpeg's probe, then a keyframe); within this time, opening
 * the camera again, or going back to the wall, finds it running and waits only for the next keyframe.
 */
export const KEEP_OPEN = "60s";
/**
 * How long a viewer waits for a stream to start. Long enough for the retiming FFmpeg's fast retry
 * loop (`retimeCommand`, 4.5 s probe + 0.5 s pause) to try up to four fresh recorder connections
 * within one request when Protect 7.3 answers with audio and no video.
 */
export const START_TIMEOUT = "20s";
/**
 * How long Unifeye waits for MediaMTX to answer a live-stream setup request (WHEP offer or HLS
 * playlist). Longer than `START_TIMEOUT` (20 s) so a camera that fails to start gets MediaMTX's
 * own answer instead of timing out the fetch and marking the relay unreachable.
 */
export const STREAM_FETCH_TIMEOUT_MS = 25_000;
/**
 * How long `<name>_src` stays open after the retiming FFmpeg stops reading it. That FFmpeg is its
 * only reader, and `<name>` already keeps it running for `KEEP_OPEN`, so lingering here buys nothing.
 * It must be shorter than the retry pause in `retimeCommand` (0.5 s): the recorder sometimes answers
 * a new connection with sound but never any video (seen on ONVIF cameras in Protect 7.3). Closing at
 * once makes every retry open a fresh connection to the recorder.
 */
export const SRC_CLOSE_AFTER = "200ms";

/**
 * Where an FFmpeg that MediaMTX runs on demand publishes the path it was started for: MediaMTX's own
 * RTSP listener on loopback, with the publisher credentials the auth hook accepts. `$RTSP_PORT` and
 * `$MTX_PATH` are filled in by MediaMTX. The mock adapter's test streams use it (services.ts).
 */
export function commandPublishUrl() {
  return `rtsp://${MTX_PUBLISH_USER}:${encodeURIComponent(config().MEDIAMTX_API_SECRET ?? "")}@127.0.0.1:$RTSP_PORT/$MTX_PATH`;
}

/**
 * The FFmpeg that MediaMTX runs to publish `<name>` from `<name>_src`. `$RTSP_PORT` and `$MTX_PATH`
 * are filled in by MediaMTX (MediaMTX expands `$VAR` itself before running the command, so the
 * shell wrapper uses no other `$` variables). On a working cold start the first keyframe arrives in
 * 1 to 5 s (median 2 s), so a 4.5 s probe catches real streams while bailing out quickly when the
 * recorder sends audio with no video (Protect 7.3 ONVIF). Retrying in the wrapper after a 0.5 s
 * pause (past `SRC_CLOSE_AFTER`) opens a fresh recorder connection right away instead of waiting
 * for MediaMTX's 5 s restart delay, fitting up to four tries inside `START_TIMEOUT`. `trap` ensures
 * MediaMTX's SIGINT/SIGTERM stops both the shell and FFmpeg cleanly.
 */
function retimeCommand(name: string) {
  const ffmpeg = [
    "ffmpeg -hide_banner -loglevel error -analyzeduration 4500000 -probesize 10000000 -fpsprobesize 0",
    `-rtsp_transport tcp -i rtsp://${MTX_PUBLISH_USER}:${encodeURIComponent(config().MEDIAMTX_API_SECRET ?? "")}@127.0.0.1:$RTSP_PORT/${name}${SRC_SUFFIX}`,
    "-map 0:v:0 -map 0:a:0? -map 0:a:0? -c:v copy -filter:a asetpts=N/SR/TB",
    "-c:a:0 aac -b:a:0 48k -c:a:1 libopus -b:a:1 48k",
    `-f rtsp -rtsp_transport tcp ${commandPublishUrl()}`,
  ].join(" ");
  return `sh -c 'trap "trap - INT TERM; kill -TERM 0; exit 0" INT TERM; while :; do ${ffmpeg} && exit 0; sleep 0.5; done'`;
}

/**
 * Leaves only the default sound track in MediaMTX's top HLS playlist. A retimed stream carries its
 * sound twice (`retimeCommand`: AAC, then Opus for WebRTC), and MediaMTX lists both as choices in one
 * group, with "opus" added to the video's codecs. Apple's player (Safari, iPhone) refuses that
 * playlist outright ("Cannot Open", CoreMedia -15517). HLS players only play the default track, the
 * first one, anyway. `opus` is dropped from the codecs only when another track was dropped with it.
 */
export function onlyDefaultAudio(playlist: string) {
  const lines = playlist.split("\n");
  const kept = lines.filter((l) => !(l.startsWith("#EXT-X-MEDIA:") && l.includes("TYPE=AUDIO") && !l.includes("DEFAULT=YES")));
  if (kept.length === lines.length) return playlist;
  return kept.map((l) => (l.startsWith("#EXT-X-STREAM-INF:") ? l.replace(/CODECS="([^"]*)"/, (_, c: string) => `CODECS="${c.split(",").filter((x) => x !== "opus").join(",")}"`) : l)).join("\n");
}

/**
 * The MediaMTX relay: its control API (v3), its WHEP listener and its HLS listener. This file is
 * the only place that knows MediaMTX's URL shapes, the Bearer-ticket convention, the WHEP
 * `location` format, the HLS cookie and redirect mechanics, and its auth hook (`authorizeHook`). MediaMTX is never reachable from
 * browsers: these listeners stay on the internal network, and every reader is authorized by
 * Unifeye through the HTTP auth hook. Only the WebRTC media port (ICE) is published.
 *
 * The requests were checked by hand against MediaMTX 1.21.4 and are pinned by tests/mediamtx.test.ts.
 */
export class MediaMtxRelay implements Relay {
  /**
   * Streams already configured, by a hash of their configuration, to skip the control API on most
   * requests. `configs` remembers how each one was built so a missing path can be created again.
   * MediaMTX 1.21.4 answers a path it no longer has with HLS 500 or WHEP 400 whose body says
   * "is not configured" — never 404, which means the path exists but nothing is publishing, or an
   * HLS segment aged out. That answer drops the one stream, creates it again and retries once.
   * The health check reads `started` from `GET /v3/info` (the process start time this version
   * exposes) and the names from `GET /v3/config/paths/list`. That list is the configured paths,
   * including on-demand ones nobody is watching; `/v3/paths/list` would omit those and look like
   * they were missing. A new start time, or a name absent from the list, creates the path again.
   * A connection failure or a failed health check still drops the whole cache.
   */
  private known = new Map<string, string>();
  private configs = new Map<string, [string, object][]>();
  /** Last `started` from `GET /v3/info`. A different value means this MediaMTX process is new. */
  private started: string | null = null;
  private restoring = new Map<string, Promise<boolean>>();
  /** One health check at a time: the sweep and a readiness probe can ask together. */
  private checking: Promise<boolean> | null = null;
  private headers() {
    return { authorization: "Basic " + Buffer.from(`${MTX_API_USER}:${config().MEDIAMTX_API_SECRET ?? ""}`).toString("base64"), "content-type": "application/json" };
  }
  private call(method: string, path: string, body?: unknown) {
    return fetch(config().MEDIAMTX_API_URL + path, { method, headers: this.headers(), body: body == null ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) }).catch(() => { throw this.unreachable(); });
  }
  /** Control API. A body that says the path is not configured is created again and the call retried once. */
  private async api(method: string, path: string, body?: unknown) {
    const run = () => this.call(method, path, body);
    const r = await run();
    // Adding or replacing a path is itself the repair; retrying it from here would loop.
    if (path.includes("/v3/config/paths/add/") || path.includes("/v3/config/paths/replace/")) {
      if (await this.missingPath(r) !== null) {
        const stream = this.lookup(decodeURIComponent(path.split("/").pop() ?? ""));
        if (stream) this.known.delete(stream);
      }
      return r;
    }
    return this.repair(r, run, "");
  }
  private unreachable() { this.known.clear(); return new RelayUnavailable(); }
  private hashPaths(paths: [string, object][]) {
    return createHash("sha256").update(JSON.stringify(paths)).digest("hex");
  }
  /** The stream that owns this MediaMTX path (`name`, or `name_src` when audio is retimed). */
  private lookup(pathName: string): string | undefined {
    if (!pathName) return undefined;
    if (this.configs.has(pathName)) return pathName;
    if (pathName.endsWith(SRC_SUFFIX)) {
      const parent = pathName.slice(0, -SRC_SUFFIX.length);
      if (this.configs.has(parent)) return parent;
    }
    for (const [stream, paths] of this.configs) if (paths.some(([p]) => p === pathName)) return stream;
    return undefined;
  }
  /**
   * MediaMTX 1.21.4 puts "path '…' is not configured" in the JSON body of a non-2xx response
   * (WHEP 400, HLS 500, and the same text from any other listener). Success bodies are video or
   * an SDP answer and are left unread. Returns the path name, or "" when the phrase has none.
   */
  private async missingPath(r: Response): Promise<string | null> {
    if (r.ok) return null;
    let text = "";
    try { text = (await r.clone().text()).slice(0, 4096); } catch { return null; }
    if (!text.includes("is not configured")) return null;
    return /path '([^']*)' is not configured/.exec(text)?.[1] ?? "";
  }
  /** Creates the stream's paths again. One attempt at a time per stream; a second caller waits for it. */
  private restore(stream: string, announce: boolean): Promise<boolean> {
    const running = this.restoring.get(stream);
    if (running) return running;
    const job = this.restoreNow(stream, announce).finally(() => { this.restoring.delete(stream); });
    this.restoring.set(stream, job);
    return job;
  }
  private async restoreNow(stream: string, announce: boolean): Promise<boolean> {
    const paths = this.configs.get(stream);
    this.known.delete(stream);
    if (!paths) return false;
    try { await this.writePaths(paths); } catch (e) { if (e instanceof RelayUnavailable) throw e; return false; }
    this.known.set(stream, this.hashPaths(paths));
    if (announce) log("warn", "relay path was missing and has been created again", { stream });
    return true;
  }
  private async writePaths(paths: [string, object][]) {
    for (const [path, conf] of paths) {
      let r = await this.api("POST", `/v3/config/paths/add/${encodeURIComponent(path)}`, conf);
      if (!r.ok) r = await this.api("POST", `/v3/config/paths/replace/${encodeURIComponent(path)}`, conf);
      if (!r.ok) throw new Error(`mediamtx path setup failed (${r.status})`);
    }
  }
  /**
   * When `r` says a path is not configured: drop it, create it again from the remembered
   * configuration, and run the request once more. A second such answer is returned as it is.
   */
  private async repair(r: Response, again: () => Promise<Response>, hint: string) {
    const missing = await this.missingPath(r);
    if (missing === null) return r;
    const stream = (missing && this.lookup(missing)) || (hint && this.configs.has(hint) ? hint : undefined);
    if (!stream) {
      if (missing) this.known.delete(missing); else this.known.clear();
      return r;
    }
    let restored = false;
    try { restored = await this.restore(stream, true); } catch (e) { if (e instanceof RelayUnavailable) throw e; return r; }
    if (!restored) return r;
    const second = await again();
    if (await this.missingPath(second) !== null) this.known.delete(stream);
    return second;
  }

  healthy() {
    if (this.checking) return this.checking;
    const run = this.check().finally(() => { this.checking = null; });
    this.checking = run;
    return run;
  }
  private async check() {
    try {
      const info = await this.call("GET", "/v3/info");
      if (!info.ok) { this.known.clear(); return false; }
      let started: string | null = null;
      try {
        const value = (await info.json() as { started?: unknown }).started;
        started = typeof value === "string" && value ? value : null;
      } catch { started = null; }
      const restarted = started !== null && this.started !== null && started !== this.started;
      if (started !== null) this.started = started;
      const names = await this.configuredNames();
      // A restart recreates every remembered path. Otherwise only names the list does not have,
      // and only when the list was actually read (an unreadable list is not "everything is missing").
      if (restarted || names) await this.restoreMissing(names ?? new Set(), restarted);
      return true;
    } catch { return false; }
  }
  /** Configured path names, or null when the list cannot be read. Empty is a real answer: MediaMTX has none. */
  private async configuredNames(): Promise<Set<string> | null> {
    const names = new Set<string>();
    for (let page = 0; page < 50; page++) {
      const r = await this.call("GET", `/v3/config/paths/list?itemsPerPage=100&page=${page}`);
      if (!r.ok) return null;
      let j: { pageCount?: number; items?: { name?: string }[] };
      try { j = await r.json() as typeof j; } catch { return null; }
      if (!Array.isArray(j.items)) return null;
      for (const item of j.items) if (item?.name) names.add(item.name);
      if (page + 1 >= (j.pageCount ?? 1)) break;
    }
    return names;
  }
  private async restoreMissing(names: Set<string>, all: boolean) {
    const due = [...this.configs.entries()].filter(([, paths]) => all || paths.some(([p]) => !names.has(p))).map(([stream]) => stream);
    if (due.length === 0) return;
    log("warn", all ? "relay restarted; creating camera paths again" : "relay is missing camera paths; creating them again", { streams: due.length });
    for (const stream of due) await this.restore(stream, false);
  }
  /**
   * Creates or updates an on-demand path. A source whose audio needs retiming gets two paths: MediaMTX
   * pulls the camera into `<name>_src` (keeping the TLS fingerprint check), and an FFmpeg that MediaMTX
   * starts on demand reads that path over loopback RTSP, copies the video, re-encodes the sound with
   * timestamps rebuilt from the sample count (AAC for HLS, Opus for WebRTC) and publishes `<name>`.
   * Readers only ever get tickets for `<name>`; the hook admits nobody but that FFmpeg to `_src`.
   */
  async ensureStream(name: string, src: LiveSource) {
    const pull = (url: string, fp: string | undefined, closeAfter: string) => ({ source: url, sourceOnDemand: true, sourceOnDemandStartTimeout: START_TIMEOUT, sourceOnDemandCloseAfter: closeAfter, rtspTransport: "tcp", ...(fp ? { sourceFingerprint: fp } : {}) });
    const run = (command: string) => ({ source: "publisher", runOnDemand: command, runOnDemandRestart: true, runOnDemandStartTimeout: START_TIMEOUT, runOnDemandCloseAfter: KEEP_OPEN });
    const paths: [string, object][] = src.kind === "command" ? [[name, run(src.command)]]
      : src.retimeAudio ? [[`${name}${SRC_SUFFIX}`, pull(src.url, src.tlsFingerprint, SRC_CLOSE_AFTER)], [name, run(retimeCommand(name))]]
      : [[name, pull(src.url, src.tlsFingerprint, KEEP_OPEN)]];
    const hash = this.hashPaths(paths);
    this.configs.set(name, paths);
    if (this.known.get(name) === hash) return;
    await this.writePaths(paths);
    this.known.set(name, hash);
  }

  async whepCreate(stream: string, ticket: string, sdpOffer: string, signal?: AbortSignal): Promise<WhepAnswer> {
    const run = () => {
      const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(STREAM_FETCH_TIMEOUT_MS)]) : AbortSignal.timeout(STREAM_FETCH_TIMEOUT_MS);
      return fetch(`${config().MEDIAMTX_WHEP_URL}/${stream}/whep`, { method: "POST", headers: { "content-type": "application/sdp", authorization: `Bearer ${ticket}` }, body: sdpOffer, signal: sig })
        .catch((e) => { if (signal?.aborted) throw e; throw this.unreachable(); });
    };
    const r = await this.repair(await run(), run, stream);
    if (r.status === 404) { this.known.delete(stream); return { outcome: "no_stream" }; }
    if (r.status !== 201) return { outcome: "failed" };
    const resource = (r.headers.get("location") ?? "").split("/").pop() ?? "";
    return { outcome: "created", sdp: await r.text(), resource, etag: r.headers.get("etag") };
  }
  whepTrickle(stream: string, resource: string, body: string | undefined, headers: Record<string, string>) {
    return this.whep("PATCH", stream, resource, body, headers);
  }
  whepClose(stream: string, resource: string, headers: Record<string, string>) {
    return this.whep("DELETE", stream, resource, undefined, headers);
  }
  private async whep(method: "PATCH" | "DELETE", stream: string, resource: string, body: string | undefined, headers: Record<string, string>) {
    const run = () => fetch(`${config().MEDIAMTX_WHEP_URL}/${stream}/whep/${resource}`, { method, headers, body, signal: AbortSignal.timeout(10_000) }).catch(() => { throw this.unreachable(); });
    return (await this.repair(await run(), run, stream)).status;
  }

  /** MediaMTX may answer with a redirect and a session cookie; both are followed and kept here, per reader. */
  hlsReader(stream: string): HlsReader {
    let cookie = "";
    const once = async (file: string, search: string, ticket: string): Promise<Response | null> => {
      let url = `${config().MEDIAMTX_HLS_URL}/${stream}/${file}${search}`;
      for (let hop = 0; hop < 4; hop++) {
        const r = await fetch(url, { redirect: "manual", headers: { authorization: `Bearer ${ticket}`, ...(cookie ? { cookie } : {}) }, signal: AbortSignal.timeout(STREAM_FETCH_TIMEOUT_MS) }).catch(() => { throw this.unreachable(); });
        const set = r.headers.getSetCookie?.() ?? [];
        if (set.length) cookie = set.map((s) => s.split(";")[0]).join("; ");
        if (r.status >= 300 && r.status < 400 && r.headers.get("location")) { url = new URL(r.headers.get("location")!, url).toString(); continue; }
        return r;
      }
      return null;
    };
    const toFile = async (file: string, r: Response | null): Promise<HlsFile> => {
      if (!r) return { outcome: "failed" };
      if (r.status === 404) { if (file.endsWith(".m3u8")) this.known.delete(stream); return { outcome: "not_found" }; }
      if (!r.ok) return { outcome: "failed" };
      if (file === "index.m3u8") return { outcome: "ok", body: new Response(onlyDefaultAudio(await r.text())).body, contentType: r.headers.get("content-type") };
      return { outcome: "ok", body: r.body, contentType: r.headers.get("content-type") };
    };
    return {
      fetch: async (file, search, ticket): Promise<HlsFile> => {
        let r = await once(file, search, ticket);
        if (r && await this.missingPath(r) !== null) {
          const restored = await this.restore(stream, true).catch((e) => { if (e instanceof RelayUnavailable) throw e; return false; });
          if (restored) {
            r = await once(file, search, ticket);
            if (r && await this.missingPath(r) !== null) this.known.delete(stream);
          } else this.known.delete(stream);
        }
        return toFile(file, r);
      },
    };
  }

  async readers(kind: ReaderKind) {
    const out: { id: string }[] = [];
    for (let page = 0; page < 50; page++) {
      const r = await this.api("GET", `/v3/${kind}/sessions/list?itemsPerPage=100&page=${page}`);
      if (!r.ok) throw new Error(`mediamtx list failed (${r.status})`);
      const j = (await r.json()) as { pageCount?: number; items?: { id: string }[] };
      out.push(...(j.items ?? []));
      if (page + 1 >= (j.pageCount ?? 1)) break;
    }
    return out;
  }
  async kick(kind: ReaderKind, id: string) {
    await this.api("POST", `/v3/${kind}/sessions/kick/${encodeURIComponent(id)}`).catch(() => {});
  }
}
