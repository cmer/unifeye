import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, setConfigForTests } from "@/server/config";
import { authorizeHook, MediaMtxRelay, onlyDefaultAudio, START_TIMEOUT, STREAM_FETCH_TIMEOUT_MS, type HookBody } from "@/server/media/mediamtx";
import { RelayUnavailable, type ReaderRequest } from "@/server/media/relay";
import { TEST_ENV } from "@/server/testing/fixture";

/**
 * Pins the requests the MediaMTX adapter sends, against a local stub that records them. The stub is
 * not MediaMTX: these tests say what Unifeye sends and how it reads the answers it expects, not
 * that MediaMTX accepts it. That was checked by hand against MediaMTX 1.21.4.
 */
interface Seen { method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string }
let server: Server, base = "", seen: Seen[] = [], down = false;
let answer: (req: Seen, res: ServerResponse) => void;
const ok = (res: ServerResponse, body: unknown = {}) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const status = (code: number) => (_: Seen, res: ServerResponse) => { res.writeHead(code); res.end(); };
const API_AUTH = "Basic " + Buffer.from("unifeye-api:api").toString("base64");

beforeAll(async () => {
  server = createServer(async (req, res) => {
    if (down) return void req.socket.destroy();
    let body = ""; for await (const c of req) body += c;
    const r = { method: req.method!, url: req.url!, headers: req.headers, body };
    seen.push(r);
    answer(r, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

let relay: MediaMtxRelay;
beforeEach(() => {
  // Distinct prefixes show which listener each call is addressed to.
  setConfigForTests(loadConfig({ ...TEST_ENV, MEDIAMTX_API_URL: base, MEDIAMTX_WHEP_URL: `${base}/whep-listener`, MEDIAMTX_HLS_URL: `${base}/hls-listener` } as unknown as NodeJS.ProcessEnv));
  relay = new MediaMtxRelay();
  seen = []; down = false; answer = (_, res) => ok(res);
});
const lines = () => seen.map((r) => `${r.method} ${r.url}`);

describe("MediaMTX adapter: control API", () => {
  it("adds an on-demand RTSP path with the API credentials, once per configuration", async () => {
    await relay.ensureStream("c_cam1_wall", { kind: "rtsp", url: "rtsps://nvr/secret", tlsFingerprint: "AB:CD" });
    expect(lines()).toEqual(["POST /v3/config/paths/add/c_cam1_wall"]);
    expect(seen[0].headers.authorization).toBe(API_AUTH);
    expect(seen[0].headers["content-type"]).toBe("application/json");
    expect(JSON.parse(seen[0].body)).toEqual({ source: "rtsps://nvr/secret", sourceOnDemand: true, sourceOnDemandStartTimeout: "20s", sourceOnDemandCloseAfter: "60s", rtspTransport: "tcp", sourceFingerprint: "AB:CD" });
    await relay.ensureStream("c_cam1_wall", { kind: "rtsp", url: "rtsps://nvr/secret", tlsFingerprint: "AB:CD" });
    expect(seen).toHaveLength(1); // unchanged: no call
    await relay.ensureStream("c_cam1_wall", { kind: "rtsp", url: "rtsps://nvr/rotated" });
    expect(seen).toHaveLength(2);
    expect(JSON.parse(seen[1].body)).toEqual({ source: "rtsps://nvr/rotated", sourceOnDemand: true, sourceOnDemandStartTimeout: "20s", sourceOnDemandCloseAfter: "60s", rtspTransport: "tcp" });
  });
  it("pulls a camera with retimed audio into an internal path, and publishes the camera path through FFmpeg", async () => {
    const src = { kind: "rtsp" as const, url: "rtsps://nvr/secret", tlsFingerprint: "AB:CD", retimeAudio: true };
    await relay.ensureStream("c_cam1_focus", src);
    expect(lines()).toEqual(["POST /v3/config/paths/add/c_cam1_focus_src", "POST /v3/config/paths/add/c_cam1_focus"]);
    // The internal path closes as soon as FFmpeg stops, so each retry gets a new connection to the recorder.
    expect(JSON.parse(seen[0].body)).toEqual({ source: "rtsps://nvr/secret", sourceOnDemand: true, sourceOnDemandStartTimeout: "20s", sourceOnDemandCloseAfter: "200ms", rtspTransport: "tcp", sourceFingerprint: "AB:CD" });
    const pub = JSON.parse(seen[1].body);
    expect(pub).toMatchObject({ source: "publisher", runOnDemandRestart: true, runOnDemandStartTimeout: "20s", runOnDemandCloseAfter: "60s" });
    expect(pub.runOnDemand).toContain("-i rtsp://unifeye-publisher:api@127.0.0.1:$RTSP_PORT/c_cam1_focus_src ");
    expect(pub.runOnDemand).toContain("-c:v copy -filter:a asetpts=N/SR/TB");
    expect(pub.runOnDemand).toContain("rtsp://unifeye-publisher:api@127.0.0.1:$RTSP_PORT/$MTX_PATH");
    expect(pub.runOnDemand).not.toContain("rtsps://nvr/secret"); // the camera URL stays in MediaMTX's source, not in a command line
    // MediaMTX expands $VAR before spawning the command, so only $RTSP_PORT and $MTX_PATH may appear.
    expect(pub.runOnDemand.match(/\$[A-Za-z0-9_{}]+/g)).toEqual(["$RTSP_PORT", "$RTSP_PORT", "$MTX_PATH"]);
    await relay.ensureStream("c_cam1_focus", src);
    expect(seen).toHaveLength(2); // unchanged: no call
  });
  it("configures a command source as a publisher path, and replaces a path that already exists", async () => {
    answer = (r, res) => (r.url.includes("/add/") ? status(400)(r, res) : ok(res));
    await relay.ensureStream("c_cam1_focus", { kind: "command", command: "ffmpeg -i x" });
    expect(lines()).toEqual(["POST /v3/config/paths/add/c_cam1_focus", "POST /v3/config/paths/replace/c_cam1_focus"]);
    expect(JSON.parse(seen[1].body)).toEqual({ source: "publisher", runOnDemand: "ffmpeg -i x", runOnDemandRestart: true, runOnDemandStartTimeout: "20s", runOnDemandCloseAfter: "60s" });
    expect(seen[1].headers.authorization).toBe(API_AUTH);
    answer = status(500);
    await expect(relay.ensureStream("c_cam2_wall", { kind: "command", command: "x" })).rejects.toThrow(/path setup failed \(500\)/);
  });
  it("lists readers page by page and kicks by id", async () => {
    answer = (r, res) => ok(res, r.url.endsWith("page=0") ? { pageCount: 2, items: [{ id: "a", path: "p" }] } : { pageCount: 2, items: [{ id: "b", path: "p" }] });
    expect((await relay.readers("webrtc")).map((x) => x.id)).toEqual(["a", "b"]);
    expect(lines()).toEqual(["GET /v3/webrtc/sessions/list?itemsPerPage=100&page=0", "GET /v3/webrtc/sessions/list?itemsPerPage=100&page=1"]);
    expect(seen[0].headers.authorization).toBe(API_AUTH);
    seen = []; answer = (_, res) => ok(res, { pageCount: 0, items: [] });
    expect(await relay.readers("hls")).toEqual([]);
    expect(lines()).toEqual(["GET /v3/hls/sessions/list?itemsPerPage=100&page=0"]);
    seen = [];
    await relay.kick("webrtc", "a b"); await relay.kick("hls", "h1");
    expect(lines()).toEqual(["POST /v3/webrtc/sessions/kick/a%20b", "POST /v3/hls/sessions/kick/h1"]);
    expect(seen[0].headers.authorization).toBe(API_AUTH); expect(seen[0].body).toBe("");
    answer = status(500);
    await expect(relay.readers("webrtc")).rejects.toThrow(/list failed/);
  });
  it("reports health from the relay info, and an unreachable relay as down without throwing", async () => {
    expect(await relay.healthy()).toBe(true);
    expect(lines()).toEqual(["GET /v3/info", "GET /v3/config/paths/list?itemsPerPage=100&page=0"]);
    expect(seen[0].headers.authorization).toBe(API_AUTH);
    answer = status(401);
    expect(await relay.healthy()).toBe(false);
    down = true;
    expect(await relay.healthy()).toBe(false);
    await expect(relay.kick("webrtc", "a")).resolves.toBeUndefined();
    await expect(relay.readers("webrtc")).rejects.toBeInstanceOf(RelayUnavailable);
    await expect(relay.ensureStream("c_cam1_wall", { kind: "command", command: "x" })).rejects.toBeInstanceOf(RelayUnavailable);
  });
});

describe("MediaMTX adapter: forgetting configured paths when MediaMTX may have restarted", () => {
  const src = { kind: "command", command: "x" } as const;
  const adds = () => seen.filter((r) => r.url.includes("/config/paths/add/")).map((r) => r.url.split("/").pop());
  beforeEach(async () => { await relay.ensureStream("c_a_wall", src); await relay.ensureStream("c_b_wall", src); seen = []; });
  const again = async () => { seen = []; down = false; answer = (_, res) => ok(res); await relay.ensureStream("c_a_wall", src); await relay.ensureStream("c_b_wall", src); return adds(); };

  it("keeps the cache while nothing is wrong", async () => { expect(await again()).toEqual([]); });
  it("forgets everything when a request cannot connect", async () => {
    down = true;
    await expect(relay.whepCreate("c_a_wall", "t", "o")).rejects.toBeInstanceOf(RelayUnavailable);
    expect(await again()).toEqual(["c_a_wall", "c_b_wall"]);
    down = true;
    await expect(relay.hlsReader("c_a_wall").fetch("index.m3u8", "", "t")).rejects.toBeInstanceOf(RelayUnavailable);
    expect(await again()).toEqual(["c_a_wall", "c_b_wall"]);
    down = true;
    await relay.kick("hls", "x");
    expect(await again()).toEqual(["c_a_wall", "c_b_wall"]);
  });
  it("forgets everything when the health check fails", async () => {
    answer = status(500);
    expect(await relay.healthy()).toBe(false);
    expect(await again()).toEqual(["c_a_wall", "c_b_wall"]);
  });
  it("forgets one stream when MediaMTX does not have it", async () => {
    answer = status(404);
    expect(await relay.whepCreate("c_a_wall", "t", "o")).toEqual({ outcome: "no_stream" });
    expect(await again()).toEqual(["c_a_wall"]);
    answer = status(404);
    expect(await relay.hlsReader("c_b_wall").fetch("index.m3u8", "", "t")).toEqual({ outcome: "not_found" });
    expect(await again()).toEqual(["c_b_wall"]);
    answer = status(404);
    expect(await relay.hlsReader("c_b_wall").fetch("seg9.mp4", "", "t")).toEqual({ outcome: "not_found" }); // a segment that aged out is not a missing path
    expect(await again()).toEqual([]);
  });
});

describe("MediaMTX adapter: a path MediaMTX says is not configured", () => {
  const src = { kind: "command", command: "x" } as const;
  const phrase = (path: string) => JSON.stringify({ status: "error", error: `path '${path}' is not configured` });
  const json = (res: ServerResponse, code: number, body: string) => { res.writeHead(code, { "content-type": "application/json" }); res.end(body); };
  const adds = () => seen.filter((r) => r.method === "POST" && r.url.includes("/config/paths/add/")).map((r) => r.url.split("/").pop());

  it("creates the path again and retries a WHEP 400 once", async () => {
    await relay.ensureStream("c_a_wall", src);
    seen = [];
    let n = 0;
    answer = (r, res) => {
      if (!r.url.includes("/whep")) return ok(res);
      n++;
      if (n === 1) return json(res, 400, phrase("c_a_wall"));
      res.writeHead(201, { "content-type": "application/sdp", location: "/c_a_wall/whep/01234567-89ab-cdef-0123-456789abcdef", etag: '"e"' });
      res.end("v=0 answer");
    };
    expect(await relay.whepCreate("c_a_wall", "t", "o")).toEqual({ outcome: "created", sdp: "v=0 answer", resource: "01234567-89ab-cdef-0123-456789abcdef", etag: '"e"' });
    expect(lines()).toEqual(["POST /whep-listener/c_a_wall/whep", "POST /v3/config/paths/add/c_a_wall", "POST /whep-listener/c_a_wall/whep"]);
    expect(JSON.parse(seen[1].body)).toEqual({ source: "publisher", runOnDemand: "x", runOnDemandRestart: true, runOnDemandStartTimeout: "20s", runOnDemandCloseAfter: "60s" });
    // The path is remembered again, so the next setup sends nothing.
    seen = []; answer = (_, res) => ok(res);
    await relay.ensureStream("c_a_wall", src);
    expect(seen).toHaveLength(0);
  });

  it("creates the path again and retries an HLS 500 once, including a segment", async () => {
    await relay.ensureStream("c_a_wall", src);
    seen = [];
    let n = 0;
    answer = (r, res) => {
      if (!r.url.includes("/hls-listener/")) return ok(res);
      n++;
      if (n === 1) return json(res, 500, phrase("c_a_wall"));
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" }); res.end("#EXTM3U\n");
    };
    const list = await relay.hlsReader("c_a_wall").fetch("index.m3u8", "", "t");
    expect(list.outcome === "ok" && await new Response(list.body).text()).toBe("#EXTM3U\n");
    expect(lines()).toEqual(["GET /hls-listener/c_a_wall/index.m3u8", "POST /v3/config/paths/add/c_a_wall", "GET /hls-listener/c_a_wall/index.m3u8"]);
    seen = []; n = 0;
    answer = (r, res) => {
      if (!r.url.includes("/hls-listener/")) return ok(res);
      n++;
      if (n === 1) return json(res, 500, phrase("c_a_wall"));
      res.writeHead(200, { "content-type": "video/mp4" }); res.end("bytes");
    };
    const seg = await relay.hlsReader("c_a_wall").fetch("seg1.mp4", "", "t");
    expect(seg.outcome === "ok" && await new Response(seg.body).text()).toBe("bytes");
    expect(lines().filter((l) => l.startsWith("GET"))).toHaveLength(2);
  });

  it("retries a WHEP trickle and a control API call once, and does not try a third time", async () => {
    await relay.ensureStream("c_a_wall", src);
    seen = [];
    let n = 0;
    answer = (r, res) => {
      if (r.method !== "PATCH") return ok(res);
      n++;
      if (n === 1) return json(res, 400, phrase("c_a_wall"));
      res.writeHead(204); res.end();
    };
    expect(await relay.whepTrickle("c_a_wall", "01234567-89ab-cdef-0123-456789abcdef", "a=candidate", { "content-type": "application/trickle-ice-sdpfrag" })).toBe(204);
    expect(lines()).toEqual(["PATCH /whep-listener/c_a_wall/whep/01234567-89ab-cdef-0123-456789abcdef", "POST /v3/config/paths/add/c_a_wall", "PATCH /whep-listener/c_a_wall/whep/01234567-89ab-cdef-0123-456789abcdef"]);

    seen = []; n = 0;
    answer = (r, res) => {
      if (!r.url.includes("/sessions/list")) return ok(res);
      n++;
      if (n === 1) return json(res, 500, phrase("c_a_wall"));
      ok(res, { pageCount: 1, items: [{ id: "a" }] });
    };
    expect((await relay.readers("webrtc")).map((x) => x.id)).toEqual(["a"]);
    expect(lines()).toEqual(["GET /v3/webrtc/sessions/list?itemsPerPage=100&page=0", "POST /v3/config/paths/add/c_a_wall", "GET /v3/webrtc/sessions/list?itemsPerPage=100&page=0"]);

    seen = [];
    answer = (r, res) => r.url.includes("/whep") ? json(res, 400, phrase("c_a_wall")) : ok(res);
    expect(await relay.whepCreate("c_a_wall", "t", "o")).toEqual({ outcome: "failed" });
    expect(seen.filter((r) => r.url.includes("/whep"))).toHaveLength(2);
    expect(adds()).toEqual(["c_a_wall"]);
  });

  it("leaves the cache alone for a different error, and does not loop when creating the path is itself refused that way", async () => {
    await relay.ensureStream("c_a_wall", src);
    seen = [];
    answer = (r, res) => json(res, 500, JSON.stringify({ status: "error", error: "server error" }));
    expect(await relay.whepCreate("c_a_wall", "t", "o")).toEqual({ outcome: "failed" });
    expect(lines()).toEqual(["POST /whep-listener/c_a_wall/whep"]);
    seen = [];
    answer = (_, res) => ok(res);
    await relay.ensureStream("c_a_wall", src);
    expect(seen).toHaveLength(0); // still cached: an ordinary failure is not a missing path
    // An aborted WHEP offer stops the upstream request without dropping the path cache.
    const ctl = new AbortController();
    let heldRes: ServerResponse | undefined;
    answer = (_, res) => { heldRes = res; ctl.abort(); };
    await expect(relay.whepCreate("c_a_wall", "t", "o", ctl.signal)).rejects.toThrow();
    heldRes?.end();
    seen = [];
    answer = (_, res) => ok(res);
    await relay.ensureStream("c_a_wall", src);
    expect(seen).toHaveLength(0); // still cached: a cancelled browser request is not a dead relay
    answer = (r, res) => json(res, 400, phrase("c_cam2_wall"));
    await expect(relay.ensureStream("c_cam2_wall", src)).rejects.toThrow(/path setup failed \(400\)/);
    expect(lines().slice(0, 2)).toEqual(["POST /v3/config/paths/add/c_cam2_wall", "POST /v3/config/paths/replace/c_cam2_wall"]);
    expect(seen).toHaveLength(2);
  });
});

describe("MediaMTX adapter: recreating paths after a restart", () => {
  const src = { kind: "command", command: "x" } as const;
  const retimed = { kind: "rtsp" as const, url: "rtsps://nvr/secret", tlsFingerprint: "AB:CD", retimeAudio: true };
  let started = "2026-11-30T00:00:00.000Z";
  let configured = new Set<string>();
  const adds = () => seen.filter((r) => r.method === "POST" && r.url.includes("/config/paths/add/")).map((r) => decodeURIComponent(r.url.split("/").pop() ?? ""));

  beforeEach(async () => {
    started = "2026-11-30T00:00:00.000Z";
    configured = new Set<string>();
    answer = (r, res) => {
      if (r.url.startsWith("/v3/info")) return ok(res, { version: "1.21.4", started });
      if (r.url.includes("/config/paths/list")) {
        const page = Number(new URL(r.url, "http://localhost").searchParams.get("page") ?? "0");
        const items = [...configured].sort();
        const slice = items.slice(page * 100, page * 100 + 100).map((name) => ({ name }));
        return ok(res, { pageCount: Math.max(1, Math.ceil(items.length / 100)), itemCount: items.length, items: slice });
      }
      if (r.url.includes("/config/paths/add/")) configured.add(decodeURIComponent(r.url.split("/").pop() ?? ""));
      ok(res);
    };
    await relay.ensureStream("c_a_wall", src);
    await relay.ensureStream("c_b_wall", src);
    configured = new Set(["c_a_wall", "c_b_wall"]);
    seen = [];
  });

  it("keeps paths that the relay still has, and reads every page of the list", async () => {
    answer = (r, res) => {
      if (r.url.startsWith("/v3/info")) return ok(res, { version: "1.21.4", started });
      if (r.url.includes("page=0")) return ok(res, { pageCount: 2, items: [{ name: "c_a_wall" }] });
      if (r.url.includes("page=1")) return ok(res, { pageCount: 2, items: [{ name: "c_b_wall" }] });
      return ok(res);
    };
    expect(await relay.healthy()).toBe(true);
    expect(lines()).toEqual(["GET /v3/info", "GET /v3/config/paths/list?itemsPerPage=100&page=0", "GET /v3/config/paths/list?itemsPerPage=100&page=1"]);
    expect(adds()).toEqual([]);
  });

  it("creates every remembered path again when the relay's start time changes", async () => {
    expect(await relay.healthy()).toBe(true); // records the start time; both paths are present
    expect(adds()).toEqual([]);
    started = "2026-12-03T00:00:00.000Z";
    configured = new Set();
    seen = [];
    expect(await relay.healthy()).toBe(true);
    expect(adds()).toEqual(["c_a_wall", "c_b_wall"]);
    seen = [];
    await relay.ensureStream("c_a_wall", src);
    await relay.ensureStream("c_b_wall", src);
    expect(seen).toHaveLength(0);
  });

  it("creates only the paths missing from the list, including an internal path", async () => {
    expect(await relay.healthy()).toBe(true);
    configured.delete("c_b_wall");
    seen = [];
    expect(await relay.healthy()).toBe(true);
    expect(adds()).toEqual(["c_b_wall"]);
    seen = [];
    await relay.ensureStream("c_cam1_focus", retimed);
    configured = new Set(["c_a_wall", "c_b_wall", "c_cam1_focus"]); // the internal path was lost; the camera path is still there
    seen = [];
    expect(await relay.healthy()).toBe(true);
    expect(adds()).toEqual(["c_cam1_focus_src", "c_cam1_focus"]);
    // The camera path already existed, so a refused add is replaced.
    answer = (r, res) => {
      if (r.url.startsWith("/v3/info")) return ok(res, { version: "1.21.4", started });
      if (r.url.includes("/config/paths/list")) return ok(res, { pageCount: 1, items: ["c_a_wall", "c_b_wall", "c_cam1_focus"].map((name) => ({ name })) });
      if (r.url.includes("/add/c_cam1_focus") && !r.url.endsWith("_src")) { res.writeHead(400); return res.end(); }
      ok(res);
    };
    seen = [];
    expect(await relay.healthy()).toBe(true);
    expect(lines().filter((l) => l.startsWith("POST"))).toEqual(["POST /v3/config/paths/add/c_cam1_focus_src", "POST /v3/config/paths/add/c_cam1_focus", "POST /v3/config/paths/replace/c_cam1_focus"]);
  });
});

describe("MediaMTX adapter: WHEP", () => {
  it("posts the offer with the ticket as a Bearer token and reads the resource from the location", async () => {
    answer = (_, res) => { res.writeHead(201, { "content-type": "application/sdp", location: "/c_cam1_wall/whep/0a1b2c3d-secret", etag: '"e1"' }); res.end("v=0 answer"); };
    expect(await relay.whepCreate("c_cam1_wall", "TICKET", "v=0 offer")).toEqual({ outcome: "created", sdp: "v=0 answer", resource: "0a1b2c3d-secret", etag: '"e1"' });
    expect(lines()).toEqual(["POST /whep-listener/c_cam1_wall/whep"]);
    expect(seen[0].headers.authorization).toBe("Bearer TICKET");
    expect(seen[0].headers["content-type"]).toBe("application/sdp");
    expect(seen[0].headers.cookie).toBeUndefined();
    expect(seen[0].body).toBe("v=0 offer");
  });
  it("maps a refusal to failed and a missing stream to no_stream", async () => {
    answer = status(401);
    expect(await relay.whepCreate("c_cam1_wall", "bad", "o")).toEqual({ outcome: "failed" });
    answer = status(404);
    expect(await relay.whepCreate("c_cam1_wall", "t", "o")).toEqual({ outcome: "no_stream" });
    answer = (_, res) => { res.writeHead(201); res.end("v=0"); }; // no location: the caller rejects the empty resource
    expect(await relay.whepCreate("c_cam1_wall", "t", "o")).toMatchObject({ outcome: "created", resource: "" });
  });
  it("forwards trickle and teardown to the resource with only the given headers, no credentials", async () => {
    answer = status(204);
    expect(await relay.whepTrickle("c_cam1_wall", "0a1b2c3d-secret", "a=candidate", { "content-type": "application/trickle-ice-sdpfrag", "if-match": '"e1"' })).toBe(204);
    answer = status(200);
    expect(await relay.whepClose("c_cam1_wall", "0a1b2c3d-secret", {})).toBe(200);
    answer = status(404);
    expect(await relay.whepClose("c_cam1_wall", "0a1b2c3d-secret", {})).toBe(404);
    expect(lines().slice(0, 2)).toEqual(["PATCH /whep-listener/c_cam1_wall/whep/0a1b2c3d-secret", "DELETE /whep-listener/c_cam1_wall/whep/0a1b2c3d-secret"]);
    expect(seen[0].headers["content-type"]).toBe("application/trickle-ice-sdpfrag"); expect(seen[0].headers["if-match"]).toBe('"e1"'); expect(seen[0].body).toBe("a=candidate");
    expect(seen[0].headers.authorization).toBeUndefined(); expect(seen[1].headers.authorization).toBeUndefined(); expect(seen[1].body).toBe("");
    down = true;
    await expect(relay.whepTrickle("c_cam1_wall", "x", "a", {})).rejects.toBeInstanceOf(RelayUnavailable);
  });
});

describe("MediaMTX adapter: HLS", () => {
  it("follows the redirect, keeps the session cookie for that reader, and sends the current ticket every time", async () => {
    answer = (r, res) => {
      if (r.url === "/hls-listener/c_cam1_wall/index.m3u8?_HLS_msn=3") { res.writeHead(302, { location: "index.m3u8?session=s1", "set-cookie": ["mtx_hls=s1; Path=/c_cam1_wall/; HttpOnly", "other=2; Max-Age=60"] }); return res.end(); }
      res.writeHead(200, { "content-type": r.url.includes(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp4" }); res.end(r.url.includes(".m3u8") ? "#EXTM3U" : "bytes");
    };
    const reader = relay.hlsReader("c_cam1_wall");
    expect(seen).toHaveLength(0); // nothing is sent until a file is asked for
    const list = await reader.fetch("index.m3u8", "?_HLS_msn=3", "TICKET");
    expect(list).toMatchObject({ outcome: "ok", contentType: "application/vnd.apple.mpegurl" });
    expect(list.outcome === "ok" && await new Response(list.body).text()).toBe("#EXTM3U");
    const seg = await reader.fetch("seg1.mp4", "", "TICKET");
    expect(seg.outcome === "ok" && await new Response(seg.body).text()).toBe("bytes");
    // A renewed ticket goes with the same cookie: the session outlives the ticket that opened it.
    await reader.fetch("seg2.mp4", "", "RENEWED");
    expect(lines()).toEqual(["GET /hls-listener/c_cam1_wall/index.m3u8?_HLS_msn=3", "GET /hls-listener/c_cam1_wall/index.m3u8?session=s1", "GET /hls-listener/c_cam1_wall/seg1.mp4", "GET /hls-listener/c_cam1_wall/seg2.mp4"]);
    expect(seen.map((r) => r.headers.authorization)).toEqual(["Bearer TICKET", "Bearer TICKET", "Bearer TICKET", "Bearer RENEWED"]);
    expect(seen.map((r) => r.headers.cookie)).toEqual([undefined, "mtx_hls=s1; other=2", "mtx_hls=s1; other=2", "mtx_hls=s1; other=2"]);
    // Another reader of the same stream starts without that cookie.
    seen = [];
    await relay.hlsReader("c_cam1_wall").fetch("seg1.mp4", "", "OTHER");
    expect(seen[0].headers.cookie).toBeUndefined(); expect(seen[0].headers.authorization).toBe("Bearer OTHER");
  });
  it("maps 404 to not_found, other errors to failed, and gives up on a redirect loop", async () => {
    answer = status(404);
    expect(await relay.hlsReader("c_cam1_wall").fetch("seg1.mp4", "", "t")).toEqual({ outcome: "not_found" });
    answer = status(401);
    expect(await relay.hlsReader("c_cam1_wall").fetch("index.m3u8", "", "t")).toEqual({ outcome: "failed" });
    seen = []; answer = (_, res) => { res.writeHead(302, { location: "/hls-listener/c_cam1_wall/index.m3u8" }); res.end(); };
    expect(await relay.hlsReader("c_cam1_wall").fetch("index.m3u8", "", "t")).toEqual({ outcome: "failed" });
    expect(seen).toHaveLength(4);
  });
  it("waits longer than MediaMTX's start timeout before declaring the relay unreachable", () => {
    expect(STREAM_FETCH_TIMEOUT_MS).toBeGreaterThan(Number.parseInt(START_TIMEOUT, 10) * 1000);
  });
});

describe("MediaMTX adapter: auth hook", () => {
  // The fixture's secrets are "hook" (in the hook URL) and "api". `admit` stands in for the gateway.
  const asked: ReaderRequest[] = [];
  const hook = (b: HookBody, secret: string | null = "hook", allow = true) => authorizeHook(secret, b, (r) => { asked.push(r); return allow; });
  beforeEach(() => { asked.length = 0; });

  it("hands a viewer to the gateway in relay-neutral terms, with the ticket however MediaMTX passed it", () => {
    expect(hook({ action: "read", protocol: "webrtc", path: "c_cam1_wall", token: "tk", id: "r1", ip: "203.0.113.9" })).toBe(true);
    expect(hook({ action: "read", protocol: "hls", path: "c_cam1_wall", password: "tk2", id: "r2" }, "hook", false)).toBe(false);
    expect(asked).toEqual([{ kind: "webrtc", stream: "c_cam1_wall", ticket: "tk", id: "r1" }, { kind: "hls", stream: "c_cam1_wall", ticket: "tk2", id: "r2" }]);
  });

  it("refuses everything without the hook secret, before asking the gateway", () => {
    for (const s of ["wrong", null]) {
      expect(hook({ action: "api", user: "unifeye-api", password: "api" }, s)).toBe(false);
      expect(hook({ action: "read", protocol: "webrtc", path: "c_cam1_wall", token: "tk", id: "r1" }, s)).toBe(false);
    }
    expect(asked).toEqual([]);
  });

  it("allows the control API only with its own credentials", () => {
    expect(hook({ action: "api", user: "unifeye-api", password: "api" })).toBe(true);
    expect(hook({ action: "api", user: "unifeye-api", password: "wrong" })).toBe(false);
    expect(hook({ action: "api", user: "unifeye-publisher", password: "api" })).toBe(false);
  });

  it("lets its own FFmpeg, from a loopback or private address, publish a camera path and read only the internal `_src` path over RTSP", () => {
    const own = (b: HookBody) => hook({ user: "unifeye-publisher", password: "api", ip: "127.0.0.1", ...b });
    expect(own({ action: "publish", path: "c_cam1_wall" })).toBe(true);
    expect(own({ action: "publish", path: "c_cam1_wall_src" })).toBe(false);
    expect(own({ action: "publish", path: "c_cam1_wall", ip: "203.0.113.9" })).toBe(false);
    expect(own({ action: "read", protocol: "rtsp", path: "c_cam1_wall_src" })).toBe(true);
    expect(own({ action: "read", protocol: "rtsp", path: "c_cam1_wall" })).toBe(false);
    expect(own({ action: "read", protocol: "rtsp", path: "c_cam1_wall_src", password: "wrong" })).toBe(false);
    expect(own({ action: "read", protocol: "rtsp", path: "c_cam1_wall_src", ip: "203.0.113.9" })).toBe(false);
    // MediaMTX may run on a container network, so private addresses count as its own too.
    for (const ip of ["10.0.0.5", "172.20.0.3", "192.168.1.2", "::1", "fd00::5"]) expect(own({ action: "publish", path: "c_cam1_wall", ip }), ip).toBe(true);
    for (const ip of ["172.32.0.1", "8.8.8.8", "2001:db8::1", undefined]) expect(own({ action: "publish", path: "c_cam1_wall", ip }), String(ip)).toBe(false);
    expect(asked).toEqual([]);
  });

  it("refuses other readers and actions without asking the gateway", () => {
    expect(hook({ action: "read", protocol: "rtsp", path: "c_cam1_wall", id: "r1" })).toBe(false);
    for (const protocol of ["rtmp", "srt"]) expect(hook({ action: "read", protocol, path: "c_cam1_wall", token: "tk", id: "r1" })).toBe(false);
    for (const action of ["playback", "metrics", "pprof"]) expect(hook({ action, token: "tk" })).toBe(false);
    expect(hook({ action: "publish", user: "unifeye-publisher", password: "api", ip: "203.0.113.9" })).toBe(false);
    expect(hook({ action: "read", protocol: "webrtc", path: "c_cam1_wall", token: "tk" })).toBe(false); // no reader id
    expect(asked).toEqual([]);
  });
});

describe("MediaMTX adapter: HLS playlists every player accepts", () => {
  // As MediaMTX 1.21.4 lists a retimed stream: AAC then Opus, both in one group.
  const retimed = [
    "#EXTM3U", "#EXT-X-VERSION:10", "#EXT-X-INDEPENDENT-SEGMENTS", "",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="audio2",AUTOSELECT=YES,DEFAULT=YES,URI="audio2_stream.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="audio3",AUTOSELECT=YES,URI="audio3_stream.m3u8"', "",
    '#EXT-X-STREAM-INF:BANDWIDTH=2104817,AVERAGE-BANDWIDTH=2103775,CODECS="avc1.640033,mp4a.40.2,opus",RESOLUTION=2048x1536,AUDIO="audio"',
    "video1_stream.m3u8", "",
  ].join("\n");

  it("keeps only the default sound track, and drops Opus from the codecs with it", () => {
    const out = onlyDefaultAudio(retimed);
    expect(out).not.toContain("audio3");
    expect(out).toContain('URI="audio2_stream.m3u8"');
    expect(out).toContain('CODECS="avc1.640033,mp4a.40.2",RESOLUTION=2048x1536');
    expect(out).toContain("video1_stream.m3u8");
  });

  it("leaves a playlist with one sound track, or none, as it is", () => {
    const one = retimed.split("\n").filter((l) => !l.includes("audio3")).join("\n").replace(',opus"', '"');
    expect(onlyDefaultAudio(one)).toBe(one);
    const opusOnly = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.640033,opus"\nvideo1_stream.m3u8\n';
    expect(onlyDefaultAudio(opusOnly)).toBe(opusOnly);
  });

  it("is applied to the top playlist the relay serves, and to nothing else", async () => {
    answer = (r, res) => { res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" }); res.end(retimed); };
    const reader = relay.hlsReader("c_cam1_focus");
    const top = await reader.fetch("index.m3u8", "", "t");
    expect(top.outcome === "ok" && await new Response(top.body).text()).toBe(onlyDefaultAudio(retimed));
    const media = await reader.fetch("video1_stream.m3u8", "", "t");
    expect(media.outcome === "ok" && await new Response(media.body).text()).toBe(retimed);
  });
});
