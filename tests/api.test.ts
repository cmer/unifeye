import { eq } from "drizzle-orm";
import { maxStreams } from "@/server/media/gateway";
import { existsSync, readdirSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleApi, SPEED_TEST_MAX_BYTES } from "@/server/api";
import { config } from "@/server/config";
import { schema } from "@/server/db";
import { makeFixture, type Fixture } from "@/server/testing/fixture";
import { HLS_PLAYLIST } from "@/server/testing/relay";

let f: Fixture;
const tokens = new Map<string, { token: string; csrf: string }>();
function sess(userId: string, fresh = false) {
  let t = fresh ? undefined : tokens.get(userId);
  if (!t) { const c = f.sessions.create(userId, {}); t = { token: c.token, csrf: c.session.csrfSecret }; tokens.set(userId, t); }
  return t;
}
async function call(userId: string | null, method: string, path: string, o: { body?: unknown; raw?: string; preview?: string; csrf?: boolean; headers?: Record<string, string>; session?: { token: string; csrf: string }; signal?: AbortSignal } = {}) {
  const h: Record<string, string> = { ...o.headers };
  if (userId) { const t = o.session ?? sess(userId); h.cookie = `unifeye_session=${t.token}`; if (o.csrf !== false && method !== "GET") h["x-csrf-token"] = t.csrf; }
  if (o.preview) h["x-unifeye-preview"] = o.preview;
  if (o.body !== undefined) h["content-type"] = "application/json";
  const res = await handleApi(new Request(`http://localhost:3000/api${path}`, { method, headers: h, body: o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body)), signal: o.signal }));
  const text = res.headers.get("content-type")?.includes("json") ? await res.clone().text() : "";
  return { res, status: res.status, data: text ? JSON.parse(text) : undefined, text };
}
const wait = async (fn: () => Promise<boolean>, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 100)); } throw new Error("timed out"); };

beforeEach(() => {
  tokens.clear();
  f = makeFixture();
  (config() as { MEDIA_CACHE_DIR: string }).MEDIA_CACHE_DIR = mkdtempSync(join(tmpdir(), "unifeye-test-"));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("authentication boundary", () => {
  it("returns 401 for every data and media route without a session", async () => {
    const cam = f.cam["Front Entrance"];
    for (const [m, p] of [["GET", "/me"], ["GET", "/cameras"], ["GET", `/cameras/${cam}/snapshot`], ["GET", `/cameras/${cam}/recordings?from=1&to=2`], ["GET", `/cameras/${cam}/playback?t=1`], ["GET", `/cameras/${cam}/playback/info?t=1`], ["POST", `/media/live/${cam}/whep`], ["GET", `/media/live/${cam}/hls/wall/index.m3u8`], ["GET", "/events"], ["GET", "/events/stream"], ["GET", "/events/x/thumbnail"], ["POST", "/exports"], ["GET", "/exports/x"], ["GET", "/exports/x/download"], ["GET", "/admin/overview"], ["GET", "/views/x"]] as const)
      expect((await call(null, m, p)).status, `${m} ${p}`).toBe(401);
  });
  it("with passwords off (the default), has no password, registration or link routes at all", async () => {
    const origin = { origin: "http://localhost:3000" };
    for (const p of ["/auth/register", "/auth/password", "/auth/password-link", "/auth/password-link/check", "/auth/reset", "/auth/local", "/login"]) for (const m of ["GET", "POST"]) expect((await call(null, m, p, { body: m === "POST" ? {} : undefined, headers: origin })).status, `${m} ${p}`).toBe(404);
    expect((await call(null, "POST", "/auth/login", { body: { username: "a", password: "b" } })).status).toBe(404); // login is a GET redirect to the identity provider only
    expect((await call(f.u.admin, "POST", "/admin/users", { body: { name: "X", username: "xx" } })).status).toBe(400);
    expect((await call(f.u.front, "POST", "/me/password", { body: { current: "a", next: "b" } })).status).toBe(404);
    expect(f.db.select().from(schema.localCredentials).all()).toEqual([]);
  });
  it("rejects cookie-authenticated writes without the CSRF token or from another origin", async () => {
    expect((await call(f.u.admin, "PUT", "/preferences", { body: { key: "theme", value: "dark" }, csrf: false })).data.error).toBe("bad_csrf_token");
    expect((await call(f.u.admin, "PUT", "/preferences", { body: { key: "theme", value: "dark" }, headers: { origin: "https://evil.example" } })).data.error).toBe("bad_origin");
    expect((await call(f.u.admin, "PUT", "/preferences", { body: { key: "theme", value: "dark" } })).status).toBe(200);
  });
  it("logout ends the session immediately", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("provider down"); }));
    const r = await call(f.u.front, "POST", "/auth/logout");
    expect(r.status).toBe(200);
    expect(r.res.headers.get("set-cookie")).toMatch(/unifeye_session=;.*Max-Age=0/);
    expect((await call(f.u.front, "GET", "/me")).status).toBe(401);
  });
  it("staff cannot reach administration, whatever they send", async () => {
    expect((await call(f.u.front, "GET", "/admin/overview")).status).toBe(403);
    expect((await call(f.u.front, "PUT", "/admin/grants", { body: { userId: f.u.front, cameraId: f.cam["Server Closet"], on: true }, headers: { "x-user-id": f.u.admin, "x-role": "admin" } })).status).toBe(403);
    expect(f.policy.canAccessCamera(f.u.front, f.cam["Server Closet"])).toBe(false);
  });
});

describe("checking a whole column of camera access", () => {
  it("grants and removes every listed camera for one person in one request, logging only real changes", async () => {
    const all = Object.values(f.cam);
    const own = () => f.db.select().from(schema.userCameraGrants).where(eq(schema.userCameraGrants.userId, f.u.front)).all().length;
    const before = own();
    expect(before).toBeLessThan(all.length);
    expect((await call(f.u.admin, "PUT", "/admin/grants", { body: { userId: f.u.front, cameraIds: all, on: true } })).status).toBe(200);
    expect(own()).toBe(all.length);
    for (const id of all) expect(f.policy.canAccessCamera(f.u.front, id)).toBe(true);
    const added = f.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "grant.add")).all();
    expect(added).toHaveLength(all.length - before);
    expect((await call(f.u.admin, "PUT", "/admin/grants", { body: { userId: f.u.front, cameraIds: all, on: false } })).status).toBe(200);
    expect(own()).toBe(0);
  });
  it("changes nothing if any listed camera is unknown", async () => {
    const r = await call(f.u.admin, "PUT", "/admin/grants", { body: { userId: f.u.front, cameraIds: [f.cam["Server Closet"], "nope"], on: true } });
    expect(r.status).toBe(404);
    expect(f.policy.canAccessCamera(f.u.front, f.cam["Server Closet"])).toBe(false);
  });
  it("is refused for staff", async () => {
    expect((await call(f.u.front, "PUT", "/admin/grants", { body: { userId: f.u.front, cameraIds: Object.values(f.cam), on: true } })).status).toBe(403);
  });
});

describe("a forbidden camera is indistinguishable from a missing one, on every route", () => {
  it("covers metadata, images, recordings, playback, live setup, events and exports", async () => {
    const bad = f.cam["Server Closet"], none = "00000000-0000-4000-8000-000000000000", t = Date.now() - 3600e3;
    const paths = (id: string): [string, string, unknown?][] => [["GET", `/cameras/${id}/snapshot`], ["GET", `/cameras/${id}/snapshot?at=${t}`], ["GET", `/cameras/${id}/recordings?from=${t - 1000}&to=${t}`], ["GET", `/cameras/${id}/playback?t=${t}`], ["GET", `/cameras/${id}/playback/info?t=${t}`], ["GET", `/cameras/${id}/playback?t=${t}&layer=high`], ["POST", `/media/live/${id}/whep?q=focus`], ["GET", `/media/live/${id}/hls/wall/index.m3u8`], ["GET", `/media/live/${id}/hls/wall/seg1.mp4`], ["GET", `/events?cameraId=${id}`], ["POST", "/exports", { cameraId: id, startMs: t, endMs: t + 5000 }]];
    const forbidden = await Promise.all(paths(bad).map(([m, p, b]) => call(f.u.front, m, p, { body: b })));
    const missing = await Promise.all(paths(none).map(([m, p, b]) => call(f.u.front, m, p, { body: b })));
    forbidden.forEach((r, i) => { expect(r.status, paths(bad)[i][1]).toBe(404); expect(r.text).toBe(missing[i].text); expect(r.text).not.toContain("Server Closet"); });
  });
  it("lists only authorized cameras and tags", async () => {
    const r = await call(f.u.front, "GET", "/cameras");
    expect(r.data.cameras.map((c: { name: string }) => c.name)).toEqual(["Front Entrance", "Loading Dock", "Lobby Front Desk", "Reception Waiting"]);
    expect(r.text).not.toMatch(/Server Closet|restricted|upper_level/);
    const tags = (await call(f.u.front, "GET", "/tags")).data.tags.map((x: { name: string }) => x.name);
    expect(tags).not.toContain("restricted");
    expect((await call(f.u.nobody, "GET", "/cameras")).data.cameras).toEqual([]);
  });
  it("returns a sanitized view: shared views expose nothing about forbidden cameras", async () => {
    const r = await call(f.u.front, "GET", `/views/${f.viewByName()["Building Overview"]}`);
    expect(r.data.cameras.map((c: { name: string }) => c.name)).toEqual(["Front Entrance", "Lobby Front Desk", "Loading Dock"]);
    expect(r.data.definition.cameraIds).toHaveLength(3);
    expect(r.data.sharing).toBeNull();
    for (const leak of ["Stock Room", f.cam["Stock Room"], f.cam["Upper Lounge"], f.cam["Parking Lot North"]]) expect(r.text).not.toContain(leak);
    expect((await call(f.u.front, "GET", `/views/${f.viewByName()["Restricted Rooms"]}`)).status).toBe(404);
    const me = (await call(f.u.front, "GET", "/me")).data;
    expect(me.recorderTimeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone); // the mock recorder keeps the server's zone
    expect(me.views.find((v: { name: string }) => v.name === "Building Overview").count).toBe(3);
  });
  it("tells the player how much live video to hold, as configured", async () => {
    expect((await call(f.u.front, "GET", "/me")).data.limits.liveBufferMs).toBe(1000);
    (config() as { LIVE_BUFFER_MS: number }).LIVE_BUFFER_MS = 0;
    expect((await call(f.u.front, "GET", "/me")).data.limits.liveBufferMs).toBe(0);
  });
  it("event listings, counts and ids never cross the permission boundary", async () => {
    const all = (await call(f.u.admin, "GET", "/events?limit=200")).data.events as { id: string; cameraId: string }[];
    const foreign = all.find((e) => e.cameraId === f.cam["Server Closet"] || e.cameraId === f.cam["Upper Hallway East"])!;
    expect(foreign).toBeTruthy();
    const mine = (await call(f.u.front, "GET", "/events?limit=200")).data;
    const allowed = new Set(f.policy.cameraIds(f.u.front));
    expect(mine.events.length).toBeGreaterThan(0);
    expect(mine.events.every((e: { cameraId: string }) => allowed.has(e.cameraId))).toBe(true);
    const small = (await call(f.u.front, "GET", "/events?limit=3")).data;
    expect(small.events).toHaveLength(3);
    expect(small.hasMore).toBe(mine.events.length > 3);
    expect((await call(f.u.nobody, "GET", "/events")).data).toMatchObject({ events: [], hasMore: false });
    // Knowing an event id for a forbidden camera gives nothing, and looks like an unknown id.
    const a = await call(f.u.front, "GET", `/events/${foreign.id}`), b = await call(f.u.front, "GET", "/events/mock-01.1.999999");
    expect(a.status).toBe(404); expect(a.text).toBe(b.text);
    expect((await call(f.u.front, "GET", `/events/${foreign.id}/thumbnail`)).status).toBe(404);
  });
  it("one camera's timeline gets a busy day of events, not just the newest 200", async () => {
    const cam = f.cam["Front Entrance"], protectId = f.policy.camera(f.u.front, cam).protectId, to = Date.now() - 60_000, from = to - 6 * 3600e3;
    for (let i = 0; i < 400; i++) f.adapter.emit({ id: `busy.${i}`, protectCameraId: protectId, type: "motion", types: ["motion"], startMs: from + i * 50_000, endMs: from + i * 50_000 + 5000, hasThumbnail: false });
    const r = (await call(f.u.front, "GET", `/events?cameraId=${cam}&from=${from}&to=${to}&limit=1000`)).data;
    expect(r.events.filter((e: { id: string }) => e.id.startsWith("busy.")).length).toBe(400);
    expect(r.events.some((e: { id: string }) => e.id === "busy.0")).toBe(true); // the oldest is still there
    // Mixed feeds keep the smaller cap.
    expect((await call(f.u.front, "GET", `/events?from=${from}&to=${to}&limit=1000`)).data.events).toHaveLength(200);
  });
  it("events carry everything detected, and a type filter matches any of it", async () => {
    const cam = f.cam["Front Entrance"], protectId = f.policy.camera(f.u.front, cam).protectId, to = Date.now() - 60_000, from = to - 3600e3;
    f.adapter.emit({ id: "both.1", protectCameraId: protectId, type: "package", types: ["package", "person"], startMs: to - 1000, endMs: to - 500, hasThumbnail: false });
    f.adapter.emit({ id: "smoke.1", protectCameraId: protectId, type: "smokeAlarm", types: ["smokeAlarm"], startMs: to - 2000, endMs: to - 1500, hasThumbnail: false });
    const ids = async (q: string) => (await call(f.u.front, "GET", `/events?cameraId=${cam}&from=${from}&to=${to}${q}`)).data.events.map((e: { id: string }) => e.id);
    const all = (await call(f.u.front, "GET", `/events?cameraId=${cam}&from=${from}&to=${to}`)).data.events;
    expect(all.find((e: { id: string }) => e.id === "both.1")).toMatchObject({ type: "package", types: ["package", "person"] });
    expect(await ids("&type=person")).toContain("both.1");
    expect(await ids("&type=audio")).toContain("smoke.1"); // "any sound"
    expect(await ids("&type=audio")).not.toContain("both.1");
  });
  it("authorized media works: snapshot, recording ranges and a playback window with byte ranges", async () => {
    const cam = f.cam["Front Entrance"], t = Date.now() - 2 * 3600e3;
    const snap = await call(f.u.front, "GET", `/cameras/${cam}/snapshot`);
    expect(snap.status).toBe(200); expect(snap.res.headers.get("content-type")).toBe("image/jpeg");
    const rec = (await call(f.u.front, "GET", `/cameras/${cam}/recordings?from=${t - 86400e3}&to=${t}`)).data;
    expect(rec.precision).toBe("exact"); expect(rec.ranges.length).toBeGreaterThan(0);
    const inside = rec.ranges[rec.ranges.length - 1][1] - 120_000;
    const pb = await call(f.u.front, "GET", `/cameras/${cam}/playback?t=${inside}`, { headers: { range: "bytes=0-99" } });
    expect(pb.status).toBe(206); expect(pb.res.headers.get("content-range")).toMatch(/^bytes 0-99\//);
    expect(Number(pb.res.headers.get("x-window-start"))).toBeLessThanOrEqual(inside);
    expect((await call(f.u.front, "GET", `/cameras/${cam}/playback?t=${Date.now() + 60000}`)).data.error).toBe("no_recording");
  });
});

describe("clip export jobs", () => {
  it("are bound to the session and camera, expire on revocation, and cannot be fetched by id alone", async () => {
    const cam = f.cam["Loading Dock"], t = Date.now() - 2 * 3600e3;
    const rec = (await call(f.u.front, "GET", `/cameras/${cam}/recordings?from=${t - 3600e3}&to=${t}`)).data.ranges as [number, number][];
    const start = rec[rec.length - 1][1] - 60_000;
    const { id } = (await call(f.u.front, "POST", "/exports", { body: { cameraId: cam, startMs: start, endMs: start + 5000 } })).data;
    await wait(async () => (await call(f.u.front, "GET", `/exports/${id}`)).data.status === "ready");
    expect((await call(f.u.front, "GET", `/exports/${id}/download`)).status).toBe(200);
    // Security also has this camera, but the job belongs to another session.
    expect((await call(f.u.sec, "GET", `/exports/${id}`)).status).toBe(404);
    expect((await call(f.u.sec, "GET", `/exports/${id}/download`)).status).toBe(404);
    expect((await call(f.u.front, "GET", `/exports/${id}/download`, { session: sess(f.u.front, true) })).status).toBe(404);
    const file = f.db.select().from(schema.exportJobs).where(eq(schema.exportJobs.id, id)).get()!.filePath!;
    f.admin.setGrant(f.actor(f.u.admin), { userId: f.u.front }, cam, false);
    expect((await call(f.u.front, "GET", `/exports/${id}/download`)).status).toBe(404);
    await wait(async () => !existsSync(file));
    expect((await call(f.u.front, "POST", "/exports", { body: { cameraId: f.cam["Front Entrance"], startMs: t - 3600e3, endMs: t + 3600e3 + 1000 } })).status).toBe(400); // longer than the clip limit
  });
  it("prepare at most two at a time per session", async () => {
    const cam = f.cam["Front Entrance"], t = Date.now() - 3 * 3600e3;
    const post = (s: number) => call(f.u.front, "POST", "/exports", { body: { cameraId: cam, startMs: t + s * 60_000, endMs: t + s * 60_000 + 30_000 } });
    const [a, b, c] = await Promise.all([post(0), post(1), post(2)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(c.status).toBe(429); expect(c.data.error).toBe("too_many_exports");
    await wait(async () => (await call(f.u.front, "GET", `/exports/${a.data.id}`)).data.status !== "running" && (await call(f.u.front, "GET", `/exports/${b.data.id}`)).data.status !== "running", 20_000);
    expect((await post(3)).status).toBe(200);
  });
});

describe("long clip exports", () => {
  it("are fetched in pieces with progress, and joined without the overlap each piece starts with", async () => {
    const cfg = config() as { MEDIA_CACHE_DIR: string };
    cfg.MEDIA_CACHE_DIR = relative(process.cwd(), cfg.MEDIA_CACHE_DIR); // FFmpeg's join list must not depend on the working folder
    const cam = f.cam["Loading Dock"], t = Date.now() - 2 * 3600e3;
    const rec = (await call(f.u.front, "GET", `/cameras/${cam}/recordings?from=${t - 3600e3}&to=${t}`)).data.ranges as [number, number][];
    const [, b] = rec.find(([x, y]) => y - x >= 12 * 60_000)!, startMs = b - 11 * 60_000, endMs = b - 30_000;
    // Like the recorder: every export is cut from the same recording, with a keyframe every second,
    // from the last keyframe at or before its start to the end of the last GOP that starts before its
    // end, so each piece's first GOP is, byte for byte, the last one of the piece before.
    const { ffmpeg } = await import("@/server/protect/ffmpeg");
    const m0 = startMs - 5500, master = join(cfg.MEDIA_CACHE_DIR, "master.mp4"), asked: [number, number][] = [];
    await f.adapter.exportClip(f.db.select().from(schema.cameras).where(eq(schema.cameras.id, cam)).get()!.protectId, m0, endMs + 5000, master);
    vi.spyOn(f.adapter, "exportClip").mockImplementation(async (_id, s0, e0, dest, o) => {
      asked.push([s0, e0]);
      // A cut takes milliseconds. The recorder takes a while and answers one export after another,
      // so the pieces finish apart and progress shows in between.
      await new Promise((r) => setTimeout(r, 400 * asked.length));
      const k0 = Math.floor((s0 - m0) / 1000), k1 = Math.ceil((e0 - m0) / 1000);
      await ffmpeg(["-ss", String(k0), "-i", master, "-t", String(k1 - k0), "-c", "copy", "-avoid_negative_ts", "make_zero", "-y", "-f", "mp4", dest], o?.signal);
    });
    const { id } = (await call(f.u.front, "POST", "/exports", { body: { cameraId: cam, startMs, endMs } })).data;
    const seen = new Set<number>();
    let etas = 0;
    await wait(async () => { const j = (await call(f.u.front, "GET", `/exports/${id}`)).data; seen.add(j.progress); if (j.etaMs != null) etas++; return j.status !== "running"; }, 60_000);
    expect(asked.length).toBe(3); // 10.5 minutes in 5-minute pieces
    expect([...seen].some((p) => p > 0 && p < 95)).toBe(true);
    expect(etas).toBeGreaterThan(0);
    const j = (await call(f.u.front, "GET", `/exports/${id}`)).data;
    expect(j.status).toBe("ready");
    expect(j.fileName).toMatch(/^Loading_Dock_.*\.mp4$/); expect(j.bytes).toBeGreaterThan(1024);
    const file = f.db.select().from(schema.exportJobs).where(eq(schema.exportJobs.id, id)).get()!.filePath!;
    const { probe } = await import("@/server/protect/ffmpeg");
    // Half a second of lead before the start and half a GOP past the end; the joins drop each lead.
    expect((await probe(file)).duration).toBeCloseTo((endMs - startMs) / 1000 + 1, 0);
  }, 90_000);

  it("play at one size when the recorder sends a low-resolution piece", async () => {
    const cam = f.cam["Loading Dock"], t = Date.now() - 2 * 3600e3;
    const rec = (await call(f.u.front, "GET", `/cameras/${cam}/recordings?from=${t - 3600e3}&to=${t}`)).data.ranges as [number, number][];
    const [, b] = rec.find(([x, y]) => y - x >= 12 * 60_000)!, startMs = b - 11 * 60_000, endMs = b - 30_000;
    // Adaptive recording: the middle five minutes had no motion, so only the low stream exists.
    const real = f.adapter.exportClip.bind(f.adapter);
    vi.spyOn(f.adapter, "exportClip").mockImplementation((id, s0, e0, dest, o) => real(id, s0, e0, dest, s0 === startMs + 5 * 60_000 ? { ...o, quality: "wall" } : o));
    const { id } = (await call(f.u.front, "POST", "/exports", { body: { cameraId: cam, startMs, endMs } })).data;
    await wait(async () => (await call(f.u.front, "GET", `/exports/${id}`)).data.status !== "running", 90_000);
    expect((await call(f.u.front, "GET", `/exports/${id}`)).data.status).toBe("ready");
    const file = f.db.select().from(schema.exportJobs).where(eq(schema.exportJobs.id, id)).get()!.filePath!;
    const { probe, videoSizes } = await import("@/server/protect/ffmpeg");
    expect((await videoSizes(file)).sizes).toEqual([{ w: 1280, h: 720 }]);
    expect((await probe(file)).duration).toBeCloseTo((endMs - startMs) / 1000, 0);
    expect(readdirSync(dirname(file))).toEqual([basename(file)]); // no pieces or resized copies left behind
  }, 120_000);

  /**
   * An adaptive camera and a minute-aligned stretch of its recordings, at least a minute inside a
   * recorded range at both ends of an 11-minute clip: a clip starting just after a gap has no lead,
   * and one ending just before a gap misses its last GOP. The minute is also one of the same lag
   * pattern each time (the simulated recorder's high stamps run late by an amount that depends on
   * the half minute).
   */
  const adaptiveSetup = async () => {
    const cam = f.cam["Loading Dock"], protectId = f.db.select().from(schema.cameras).where(eq(schema.cameras.id, cam)).get()!.protectId, t = Date.now() - 2 * 3600e3;
    f.adapter.adaptive.add(protectId); // high resolution only in seconds 12.5-21.5 of every half minute
    const rec = (await call(f.u.front, "GET", `/cameras/${cam}/recordings?from=${t - 6 * 3600e3}&to=${t}`)).data.ranges as [number, number][];
    const [a] = rec.find(([x, y]) => y - x >= 18 * 60_000)!;
    let startMs = Math.ceil(a / 60_000 + 1) * 60_000;
    while (Math.floor(startMs / 60_000) % 5 !== 4) startMs += 60_000;
    f.s.recordings.retryDelaysMs = [10, 10];
    return { cam, startMs, real: f.adapter.exportClip.bind(f.adapter), types: await import("@/server/protect/types") };
  };
  it("keep every minute of an adaptive recording, at the high resolution", async () => {
    const { cam, startMs } = await adaptiveSetup(), endMs = startMs + 6 * 60_000;
    const { id } = (await call(f.u.front, "POST", "/exports", { body: { cameraId: cam, startMs, endMs } })).data;
    await wait(async () => (await call(f.u.front, "GET", `/exports/${id}`)).data.status !== "running", 110_000);
    expect((await call(f.u.front, "GET", `/exports/${id}`)).data.status).toBe("ready");
    const file = f.db.select().from(schema.exportJobs).where(eq(schema.exportJobs.id, id)).get()!.filePath!;
    const { probe, videoSizes } = await import("@/server/protect/ffmpeg");
    expect((await videoSizes(file)).sizes).toEqual([{ w: 1280, h: 720 }]);
    // Six minutes, plus the half second of the low-resolution lead before the start (the simulated
    // recorder's keyframes are half a second past each second); before, only the 108 s of
    // high-resolution stretches came out.
    expect((await probe(file)).duration).toBeCloseTo(6 * 60 + 0.5, 0);
    expect(readdirSync(dirname(file))).toEqual([basename(file)]);
  }, 120_000);

  const finished = async (cam: string, startMs: number, endMs: number) => {
    const { id } = (await call(f.u.front, "POST", "/exports", { body: { cameraId: cam, startMs, endMs } })).data;
    await wait(async () => (await call(f.u.front, "GET", `/exports/${id}`)).data.status !== "running", 110_000);
    const j = (await call(f.u.front, "GET", `/exports/${id}`)).data;
    const { probe } = await import("@/server/protect/ffmpeg");
    return { j, duration: (await probe(f.db.select().from(schema.exportJobs).where(eq(schema.exportJobs.id, id)).get()!.filePath!)).duration };
  };

  it("keep the moment before an adaptive piece when the piece before it is left out", async () => {
    const { cam, startMs, real, types } = await adaptiveSetup(), middle = startMs + 5 * 60_000;
    vi.spyOn(f.adapter, "exportClip").mockImplementation((id, s0, e0, dest, o) => s0 === middle ? Promise.reject(new types.RecorderBusyError(503)) : real(id, s0, e0, dest, o));
    const { j, duration } = await finished(cam, startMs, startMs + 11 * 60_000);
    expect(j.status).toBe("ready"); expect(j.gap).toBe("busy");
    // Five minutes and the last minute, each with the half second before it (the simulated recorder
    // starts on the keyframe half a second early): with nothing before it, the last piece keeps its own.
    expect(duration).toBeCloseTo(5 * 60 + 0.5 + 60 + 0.5, 0);
  }, 120_000);

  it("don't repeat a moment where an adaptive piece is followed by a high-resolution one", async () => {
    const { cam, startMs, real, types } = await adaptiveSetup(), second = startMs + 5 * 60_000;
    // The second piece only has the high resolution, so it is saved as it is, starting with the high
    // keyframe the first piece ended with.
    vi.spyOn(f.adapter, "exportClip").mockImplementation((id, s0, e0, dest, o) => s0 === second && o?.quality === "wall" ? Promise.reject(new types.NoRecordingError()) : real(id, s0, e0, dest, o));
    const { j, duration } = await finished(cam, startMs, startMs + 6 * 60_000);
    expect(j.status).toBe("ready");
    // Five minutes and the half second before, then the high-resolution GOPs the recorder stamped in
    // the last minute, without the one the first piece already showed. A high-resolution export goes
    // by the recorder's stamps, which run late: of the 18 seconds of motion in that minute, the last
    // few are stamped after it and the export leaves them out. Nothing is shown twice.
    expect(duration).toBeGreaterThan(5 * 60 + 0.5 + 14);
    expect(duration).toBeLessThan(5 * 60 + 0.5 + 2 * 9 + 0.5);
  }, 120_000);

  it("keep a stretch the recorder only has in low resolution", async () => {
    const cam = f.cam["Loading Dock"], t = Date.now() - 2 * 3600e3;
    const rec = (await call(f.u.front, "GET", `/cameras/${cam}/recordings?from=${t - 3600e3}&to=${t}`)).data.ranges as [number, number][];
    const [, b] = rec.find(([x, y]) => y - x >= 12 * 60_000)!, startMs = b - 11 * 60_000, endMs = b - 30_000;
    const real = f.adapter.exportClip.bind(f.adapter), { NoRecordingError } = await import("@/server/protect/types");
    vi.spyOn(f.adapter, "exportClip").mockImplementation((id, s0, e0, dest, o) => s0 === startMs + 5 * 60_000 && o?.quality === "focus" ? Promise.reject(new NoRecordingError()) : real(id, s0, e0, dest, o));
    const { id } = (await call(f.u.front, "POST", "/exports", { body: { cameraId: cam, startMs, endMs } })).data;
    await wait(async () => (await call(f.u.front, "GET", `/exports/${id}`)).data.status !== "running", 90_000);
    expect((await call(f.u.front, "GET", `/exports/${id}`)).data.status).toBe("ready");
    const file = f.db.select().from(schema.exportJobs).where(eq(schema.exportJobs.id, id)).get()!.filePath!;
    const { probe, videoSizes } = await import("@/server/protect/ffmpeg");
    expect((await videoSizes(file)).sizes).toEqual([{ w: 1280, h: 720 }]);
    expect((await probe(file)).duration).toBeCloseTo((endMs - startMs) / 1000, 0);
  }, 120_000);
});

describe("clip exports when the recorder fails part of the clip", () => {
  const setup = async () => {
    const cam = f.cam["Loading Dock"], t = Date.now() - 2 * 3600e3;
    const rec = (await call(f.u.front, "GET", `/cameras/${cam}/recordings?from=${t - 3600e3}&to=${t}`)).data.ranges as [number, number][];
    const [, b] = rec.find(([x, y]) => y - x >= 12 * 60_000)!, startMs = b - 11 * 60_000, endMs = b - 30_000;
    f.s.recordings.retryDelaysMs = [10, 10];
    const real = f.adapter.exportClip.bind(f.adapter), types = await import("@/server/protect/types");
    return { cam, startMs, endMs, middle: startMs + 5 * 60_000, real, types };
  };
  const run = async (cam: string, startMs: number, endMs: number) => {
    const { id } = (await call(f.u.front, "POST", "/exports", { body: { cameraId: cam, startMs, endMs } })).data;
    await wait(async () => (await call(f.u.front, "GET", `/exports/${id}`)).data.status !== "running", 90_000);
    const j = (await call(f.u.front, "GET", `/exports/${id}`)).data;
    const file = f.db.select().from(schema.exportJobs).where(eq(schema.exportJobs.id, id)).get()!.filePath!;
    return { j, file };
  };

  it("tries a piece again and keeps all of it when the recorder recovers", async () => {
    const { cam, startMs, endMs, middle, real, types } = await setup();
    let fails = 2;
    vi.spyOn(f.adapter, "exportClip").mockImplementation((id, s0, e0, dest, o) => s0 === middle && fails > 0 ? (fails--, Promise.reject(new types.RecorderBusyError(503))) : real(id, s0, e0, dest, o));
    const { j, file } = await run(cam, startMs, endMs);
    expect(fails).toBe(0);
    expect(j.status).toBe("ready"); expect(j.gap).toBeNull();
    expect(j.durationMs / 1000).toBeCloseTo((endMs - startMs) / 1000, 0);
    const { probe } = await import("@/server/protect/ffmpeg");
    expect((await probe(file)).duration).toBeCloseTo((endMs - startMs) / 1000, 0);
  }, 120_000);

  it("says time is missing because the recorder was busy when a piece keeps failing", async () => {
    const { cam, startMs, endMs, middle, real, types } = await setup();
    let tries = 0;
    vi.spyOn(f.adapter, "exportClip").mockImplementation((id, s0, e0, dest, o) => s0 === middle ? (tries++, Promise.reject(new types.RecorderBusyError(500))) : real(id, s0, e0, dest, o));
    const { j } = await run(cam, startMs, endMs);
    expect(tries).toBe(6); // three tries on the high channel, then three on the low one
    expect(j.status).toBe("ready"); expect(j.gap).toBe("busy");
    expect(j.durationMs / 1000).toBeCloseTo((endMs - startMs - 5 * 60_000) / 1000, 0);
  }, 120_000);

  it("says time wasn't recorded when the recorder has nothing for a piece, without retrying", async () => {
    const { cam, startMs, endMs, middle, real, types } = await setup();
    let tries = 0;
    vi.spyOn(f.adapter, "exportClip").mockImplementation((id, s0, e0, dest, o) => s0 === middle ? (tries++, Promise.reject(new types.NoRecordingError())) : real(id, s0, e0, dest, o));
    const { j } = await run(cam, startMs, endMs);
    expect(tries).toBe(2); // once per channel
    expect(j.status).toBe("ready"); expect(j.gap).toBe("unrecorded");
  }, 120_000);

  it("fails with a busy message when no piece could be exported", async () => {
    const { cam, startMs, endMs, types } = await setup();
    vi.spyOn(f.adapter, "exportClip").mockImplementation(() => Promise.reject(new types.RecorderBusyError(503)));
    const { j } = await run(cam, startMs, endMs);
    expect(j.status).toBe("failed"); expect(j.error).toBe("The recorder is busy. Try again in a few minutes.");
  }, 60_000);
});

describe("who may save clips", () => {
  const allStaff = () => f.db.select().from(schema.groups).where(eq(schema.groups.isAllStaff, true)).get()!;
  const setClips = (groupId: string, on: boolean) => call(f.u.admin, "PATCH", `/admin/groups/${groupId}`, { body: { canExportClips: on } });
  const lastMinute = async (userId: string, cam: string) => {
    const t = Date.now() - 2 * 3600e3, rec = (await call(userId, "GET", `/cameras/${cam}/recordings?from=${t - 3600e3}&to=${t}`)).data.ranges as [number, number][];
    return rec[rec.length - 1][1] - 60_000;
  };

  it("everyone may by default, through the built-in Everyone group", async () => {
    expect(allStaff()).toMatchObject({ name: "Everyone", canExportClips: true });
    expect(f.db.select().from(schema.groups).where(eq(schema.groups.isAllStaff, true)).all()).toHaveLength(1);
    expect((await call(f.u.nobody, "GET", "/me")).data.subject.canExportClips).toBe(true);
  });

  it("staff need a group that allows it; administrators always may", async () => {
    expect((await setClips(allStaff().id, false)).status).toBeLessThan(300);
    const cam = f.cam["Front Entrance"], start = await lastMinute(f.u.front, cam), body = { cameraId: cam, startMs: start, endMs: start + 5000 };
    expect((await call(f.u.front, "GET", "/me")).data.subject.canExportClips).toBe(false);
    const no = await call(f.u.front, "POST", "/exports", { body });
    expect(no.status).toBe(403); expect(no.data.error).toBe("clips_not_allowed");
    // A camera they can't see still looks exactly like a missing one, not forbidden.
    expect(f.cam["Server Closet"]).toBeDefined();
    const hidden = await call(f.u.front, "POST", "/exports", { body: { ...body, cameraId: f.cam["Server Closet"] } });
    const missing = await call(f.u.front, "POST", "/exports", { body: { ...body, cameraId: "00000000-0000-4000-8000-000000000000" } });
    expect(hidden.status).toBe(404); expect(hidden.text).toBe(missing.text);
    expect((await call(f.u.admin, "POST", "/exports", { body })).status).toBe(200);
    expect((await call(f.u.admin, "GET", "/me")).data.subject.canExportClips).toBe(true);

    await setClips(f.g["Front Desk Team"], true);
    expect((await call(f.u.front, "GET", "/me")).data.subject.canExportClips).toBe(true);
    expect((await call(f.u.front, "POST", "/exports", { body })).status).toBe(200);
    expect((await call(f.u.upper, "GET", "/me")).data.subject.canExportClips).toBe(false); // not in that group

    const ov = (await call(f.u.admin, "GET", "/admin/overview")).data;
    expect(ov.groups.find((g: { id: string }) => g.id === f.g["Front Desk Team"]).canExportClips).toBe(true);
    expect(ov.users.find((u: { id: string }) => u.id === f.u.front).canExportClips).toBe(true);
    expect(ov.users.find((u: { id: string }) => u.id === f.u.upper).canExportClips).toBe(false);
  });

  it("See as staff uses the person's setting", async () => {
    await setClips(allStaff().id, false);
    const pv = (await call(f.u.admin, "POST", "/preview", { body: { userId: f.u.front } })).data.token as string;
    expect((await call(f.u.admin, "GET", "/me", { preview: pv })).data.subject.canExportClips).toBe(false);
    const cam = f.cam["Front Entrance"];
    expect((await call(f.u.admin, "POST", "/exports", { preview: pv, body: { cameraId: cam, startMs: Date.now() - 3600e3, endMs: Date.now() - 3595e3 } })).status).toBe(403);
  });

  it("taking it away removes finished clips and stops ones in progress", async () => {
    const cam = f.cam["Loading Dock"], start = await lastMinute(f.u.front, cam);
    const { id } = (await call(f.u.front, "POST", "/exports", { body: { cameraId: cam, startMs: start, endMs: start + 5000 } })).data;
    await wait(async () => (await call(f.u.front, "GET", `/exports/${id}`)).data.status === "ready");
    const file = f.db.select().from(schema.exportJobs).where(eq(schema.exportJobs.id, id)).get()!.filePath!;
    // Another group allowing it keeps the clip.
    await setClips(f.g["Front Desk Team"], true);
    await setClips(allStaff().id, false);
    expect((await call(f.u.front, "GET", `/exports/${id}/download`)).status).toBe(200);
    await setClips(f.g["Front Desk Team"], false);
    expect((await call(f.u.front, "GET", `/exports/${id}/download`)).status).toBe(404);
    expect((await call(f.u.front, "GET", `/exports/${id}`)).status).toBe(404);
    await wait(async () => !existsSync(file), 2000);

    await setClips(allStaff().id, true);
    const t = Date.now() - 3 * 3600e3, running = (await call(f.u.front, "POST", "/exports", { body: { cameraId: f.cam["Front Entrance"], startMs: t, endMs: t + 20 * 60_000 } })).data.id;
    await setClips(allStaff().id, false);
    await wait(async () => !f.db.select().from(schema.exportJobs).where(eq(schema.exportJobs.id, running)).get(), 5000);
  }, 30_000);

  it("only administrators can change it, and the change is recorded", async () => {
    expect((await call(f.u.front, "PATCH", `/admin/groups/${f.g["Front Desk Team"]}`, { body: { canExportClips: true } })).status).toBe(403);
    await setClips(f.g["Front Desk Team"], true);
    const entry = f.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "group.update")).all().at(-1)!;
    expect(entry).toMatchObject({ targetId: f.g["Front Desk Team"], detail: { canExportClips: true } });
  });
});

describe("clip exports made during See as staff", () => {
  it("are refused and cleaned up once that preview ends, even through another live preview of the same person", async () => {
    const cam = f.cam["Loading Dock"], t = Date.now() - 2 * 3600e3;
    const pv = (await call(f.u.admin, "POST", "/preview", { body: { userId: f.u.front } })).data.token as string;
    const other = (await call(f.u.admin, "POST", "/preview", { body: { userId: f.u.front } })).data.token as string; // a second tab
    const rec = (await call(f.u.admin, "GET", `/cameras/${cam}/recordings?from=${t - 3600e3}&to=${t}`, { preview: pv })).data.ranges as [number, number][];
    const start = rec[rec.length - 1][1] - 60_000;
    const { id } = (await call(f.u.admin, "POST", "/exports", { preview: pv, body: { cameraId: cam, startMs: start, endMs: start + 5000 } })).data;
    await wait(async () => (await call(f.u.admin, "GET", `/exports/${id}`, { preview: pv })).data.status === "ready");
    const job = f.db.select().from(schema.exportJobs).where(eq(schema.exportJobs.id, id)).get()!;
    expect(job).toMatchObject({ subjectId: f.u.front, previewId: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((await call(f.u.admin, "GET", `/exports/${id}/download`, { preview: pv })).status).toBe(200);
    expect((await call(f.u.admin, "GET", `/exports/${id}/download`)).status).toBe(404); // outside the preview the administrator is another subject
    expect(existsSync(job.filePath!)).toBe(true);

    expect((await call(f.u.admin, "DELETE", "/preview", { preview: pv })).status).toBeLessThan(300);
    expect((await call(f.u.admin, "GET", `/exports/${id}/download`, { preview: pv })).status).toBe(409); // the preview itself is over
    expect((await call(f.u.admin, "GET", `/exports/${id}`, { preview: other })).status).toBe(404);
    expect((await call(f.u.admin, "GET", `/exports/${id}/download`, { preview: other })).status).toBe(404);
    await wait(async () => !existsSync(job.filePath!), 2000);
    await wait(async () => !f.db.select().from(schema.exportJobs).where(eq(schema.exportJobs.id, id)).get(), 2000);
    expect((await call(f.u.admin, "GET", "/cameras", { preview: other })).status).toBe(200); // the other preview is untouched
  });
  it("are cleaned up when the preview times out with no request to notice it", async () => {
    const cam = f.cam["Loading Dock"], t = Date.now() - 2 * 3600e3;
    const pv = (await call(f.u.admin, "POST", "/preview", { body: { userId: f.u.front } })).data.token as string;
    const { id } = (await call(f.u.admin, "POST", "/exports", { preview: pv, body: { cameraId: cam, startMs: t, endMs: t + 5000 } })).data;
    await wait(async () => (await call(f.u.admin, "GET", `/exports/${id}`, { preview: pv })).data.status !== "running");
    const job = f.db.select().from(schema.exportJobs).where(eq(schema.exportJobs.id, id)).get()!;
    f.db.update(schema.previewContexts).set({ expiresAt: Date.now() - 1 }).where(eq(schema.previewContexts.id, job.previewId!)).run();
    f.s.access.expireDue(); // the revocation timer
    await wait(async () => !f.db.select().from(schema.exportJobs).where(eq(schema.exportJobs.id, id)).get(), 2000);
    expect(existsSync(job.filePath!)).toBe(false);
  });
});

// The relay here is the in-memory one from the fixture. It asks the gateway (`Media.admit`) before admitting any reader.
describe("media tickets and active-stream revocation", () => {
  const whep = (userId: string, camera: string, q = "", signal?: AbortSignal) => call(userId, "POST", `/media/live/${f.cam[camera]}/whep${q}`, { raw: "v=0 offer", signal });
  const hls = (userId: string | null, camera: string, file: string) => call(userId, "GET", `/media/live/${f.cam[camera]}/hls/wall/${file}`);
  const kicked = (id: string, ms = 2000) => wait(async () => f.relay.kicked.includes(id), ms); // well inside the 30 s bound

  it("admits a reader only with a fresh ticket for the right path, once", async () => {
    const cam = f.cam["Front Entrance"];
    const r = await whep(f.u.front, "Front Entrance", "?q=wall");
    expect(r.status).toBe(201); expect(r.res.headers.get("location")).toMatch(/^\/api\/media\/live\/whep\//);
    expect(await r.res.text()).toBe("v=0 answer");
    expect(f.relay.tickets).toHaveLength(1);
    const admit = (o: { stream?: string; ticket: string; kind?: "webrtc" | "hls" }) => f.s.media.admit({ kind: "webrtc", stream: `c_${cam}_wall`, id: "mtx-x", ...o });
    expect(admit({ ticket: f.relay.tickets[0] })).toBe(false); // single use: replay by anyone fails
    expect(admit({ ticket: "guess" })).toBe(false);
    expect(admit({ ticket: "" })).toBe(false); // direct, unauthenticated access to the relay
    // How MediaMTX's own traffic and other protocols are answered is pinned in tests/mediamtx.test.ts.
    // The WHEP resource belongs to the session that created it.
    const secret = r.res.headers.get("location")!.split("/").pop();
    expect((await call(f.u.sec, "DELETE", `/media/live/whep/${secret}`)).status).toBe(404);
    expect((await call(f.u.front, "PATCH", `/media/live/whep/${secret}`, { raw: "a=candidate" })).status).toBe(204);
    expect((await call(f.u.front, "DELETE", `/media/live/whep/${secret}`)).status).toBe(200);
    expect((await call(f.u.front, "PATCH", `/media/live/whep/${secret}`, { raw: "a=candidate" })).status).toBe(404); // gone after teardown
    expect(f.relay.ids("webrtc")).toEqual([]);
  });
  it("limits distinct streams per session, not relay readers, and frees a slot when WebRTC is torn down", async () => {
    (config() as { MAX_WALL_STREAMS: number }).MAX_WALL_STREAMS = -1; // a limit of 2 streams
    const hlsQ = (camera: string, q: string) => call(f.u.front, "GET", `/media/live/${f.cam[camera]}/hls/${q}/index.m3u8`);
    expect((await whep(f.u.front, "Front Entrance", "?q=wall")).status).toBe(201);
    const dock = await whep(f.u.front, "Loading Dock", "?q=wall");
    expect(dock.status).toBe(201);
    expect((await hlsQ("Front Entrance", "focus")).status).toBe(429); // a third stream
    // More readers for a stream already open are not more streams: a retry, or the HLS fallback.
    expect((await whep(f.u.front, "Front Entrance", "?q=wall")).status).toBe(201);
    expect((await hlsQ("Loading Dock", "wall")).status).toBe(200);
    const secret = dock.res.headers.get("location")!.split("/").pop();
    expect((await call(f.u.front, "DELETE", `/media/live/whep/${secret}`)).status).toBe(200);
    expect((await hlsQ("Front Entrance", "focus")).status).toBe(429); // the dock's HLS reader still holds that slot
  });
  it("frees a stream slot as soon as its WebRTC session is torn down, without waiting for a sweep", async () => {
    (config() as { MAX_WALL_STREAMS: number }).MAX_WALL_STREAMS = -1; // a limit of 2 streams
    expect((await whep(f.u.front, "Front Entrance", "?q=wall")).status).toBe(201);
    const dock = await whep(f.u.front, "Loading Dock", "?q=wall");
    expect((await hls(f.u.front, "Front Entrance", "index.m3u8")).status).toBe(200); // same stream as an open one
    expect((await call(f.u.front, "GET", `/media/live/${f.cam["Loading Dock"]}/hls/focus/index.m3u8`)).status).toBe(429);
    expect((await call(f.u.front, "DELETE", `/media/live/whep/${dock.res.headers.get("location")!.split("/").pop()}`)).status).toBe(200);
    expect((await call(f.u.front, "GET", `/media/live/${f.cam["Loading Dock"]}/hls/focus/index.m3u8`)).status).toBe(200);
  });
  it("does not hold a stream slot for a WebRTC offer that failed after the relay admitted it", async () => {
    (config() as { MAX_WALL_STREAMS: number }).MAX_WALL_STREAMS = -1; // a limit of 2 streams
    expect((await whep(f.u.front, "Front Entrance", "?q=wall")).status).toBe(201);
    f.relay.whepFailsAfterAdmit = true;
    expect((await whep(f.u.front, "Loading Dock", "?q=wall")).status).toBe(502);
    f.relay.whepFailsAfterAdmit = false;
    expect((await whep(f.u.front, "Loading Dock", "?q=focus")).status).toBe(201); // the failed one left no slot behind
  });
  it("frees a stream slot and kicks the reader when an in-flight WebRTC offer is aborted or throws after admission", async () => {
    (config() as { MAX_WALL_STREAMS: number }).MAX_WALL_STREAMS = -1; // a limit of 2 streams
    expect((await whep(f.u.front, "Front Entrance", "?q=wall")).status).toBe(201);
    // Aborted while MediaMTX is waiting for the stream to start after the hook admitted the reader.
    const release = f.relay.holdWhep();
    const ctl = new AbortController();
    const pending = whep(f.u.front, "Loading Dock", "?q=wall", ctl.signal);
    await wait(async () => f.relay.tickets.length === 2, 2000);
    ctl.abort();
    expect((await pending).status).toBe(499);
    release();
    expect(f.relay.kicked).toHaveLength(1);
    // A relay timeout or disconnect after admission frees the slot too.
    f.relay.whepThrowsAfterAdmit = true;
    expect((await whep(f.u.front, "Loading Dock", "?q=wall")).status).toBe(503);
    f.relay.whepThrowsAfterAdmit = false;
    expect(f.relay.kicked).toHaveLength(2);
    // Neither left a slot behind: the second stream slot is still available.
    expect((await whep(f.u.front, "Loading Dock", "?q=focus")).status).toBe(201);
  });
  it("releases an HLS stream's slot as soon as the player stops it, and only that session's", async () => {
    (config() as { MAX_WALL_STREAMS: number }).MAX_WALL_STREAMS = -1; // a limit of 2 streams
    const playlist = (u: string, camera: string, q = "wall") => call(u, "GET", `/media/live/${f.cam[camera]}/hls/${q}/index.m3u8`);
    expect((await playlist(f.u.front, "Front Entrance")).status).toBe(200);
    expect((await playlist(f.u.sec, "Front Entrance")).status).toBe(200); // another person watching the same camera
    expect((await playlist(f.u.front, "Loading Dock")).status).toBe(200);
    expect((await playlist(f.u.front, "Front Entrance", "focus")).status).toBe(429); // a third stream
    const before = f.relay.ids("hls");
    expect((await call(f.u.front, "DELETE", `/media/live/${f.cam["Loading Dock"]}/hls/wall`)).status).toBe(200);
    expect(f.relay.ids("hls")).toHaveLength(before.length - 1); // that reader is gone from the relay
    expect((await playlist(f.u.front, "Front Entrance", "focus")).status).toBe(200); // the slot is free at once
    expect((await call(f.u.front, "DELETE", `/media/live/${f.cam["Front Entrance"]}/hls/wall`)).status).toBe(200);
    expect((await playlist(f.u.sec, "Front Entrance")).status).toBe(200); // the other person's stream is untouched
    expect(f.relay.kicked).toHaveLength(2);
    expect((await call(f.u.front, "DELETE", "/media/live/no-such-camera/hls/wall")).status).toBe(200); // same answer for any id
    expect((await call(f.u.front, "DELETE", `/media/live/${f.cam["Loading Dock"]}/hls/wall`, { csrf: false })).status).toBe(403);
  });
  it("tells only administrators which cameras are recording, and not while previewing as staff", async () => {
    const r = await call(f.u.admin, "GET", "/recording");
    expect(r.status).toBe(200);
    const ids = (r.data as { cameraIds: string[] }).cameraIds;
    expect(ids).toContain(f.cam["Front Entrance"]); // the mock's continuously recording camera
    expect(ids.every((id) => Object.values(f.cam).includes(id))).toBe(true);
    expect((await call(f.u.front, "GET", "/recording")).status).toBe(403);
    expect((await call(null, "GET", "/recording")).status).toBe(401);
    const pv = await call(f.u.admin, "POST", "/preview", { body: { userId: f.u.front } });
    expect((await call(f.u.admin, "GET", "/recording", { preview: (pv.data as { token: string }).token })).status).toBe(403);
    expect((await call(f.u.front, "GET", "/cameras")).text).not.toMatch(/recording/i); // nothing about recording reaches staff
  });
  it("stops an active stream when the grant, the account or the session goes away", async () => {
    await whep(f.u.front, "Loading Dock"); await whep(f.u.front, "Front Entrance"); await whep(f.u.upper, "Upper Lounge");
    const [dock, entrance, lounge] = f.relay.ids("webrtc");
    const unknown = f.relay.intruder("webrtc");
    f.admin.setGrant(f.actor(f.u.admin), { userId: f.u.front }, f.cam["Loading Dock"], false);
    await kicked(dock);
    await kicked(unknown); // readers Unifeye did not admit are removed
    expect(f.relay.kicked).not.toContain(entrance); expect(f.relay.kicked).not.toContain(lounge);
    f.admin.updateUser(f.actor(f.u.admin), f.u.upper, { status: "disabled" });
    await kicked(lounge);
    f.sessions.revokeUser(f.u.front, "logout");
    await kicked(entrance);
    expect((await whep(f.u.front, "Front Entrance")).status).toBe(401);
    expect(f.relay.ids("webrtc")).toEqual([]);
  });
  it("a revocation that lands while a sweep is running is swept right after it, and later ones still are", async () => {
    await whep(f.u.front, "Loading Dock"); await whep(f.u.upper, "Upper Lounge");
    const [dock, lounge] = f.relay.ids("webrtc");
    const release = f.relay.holdListing();
    const running = f.s.media.sweep(); // e.g. the timer's sweep, waiting on the relay
    f.admin.setGrant(f.actor(f.u.admin), { userId: f.u.front }, f.cam["Loading Dock"], false);
    await new Promise((r) => setTimeout(r, 20)); // the signal's sweep finds one already running
    expect(f.relay.kicked).toEqual([]);
    release();
    await running;
    await kicked(dock);
    f.sessions.revokeUser(f.u.upper, "logout");
    await kicked(lounge);
  });

  it("serves the HLS fallback through the gateway, asking the hook when the player opens a session", async () => {
    const list = await hls(f.u.front, "Front Entrance", "index.m3u8");
    expect(list.status).toBe(200);
    expect(list.res.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
    expect(list.res.headers.get("cache-control")).toBe("no-store");
    expect(list.res.headers.get("set-cookie")).toBeNull(); expect(list.res.headers.get("location")).toBeNull();
    expect(await list.res.text()).toBe(HLS_PLAYLIST);
    const seg = await hls(f.u.front, "Front Entrance", "seg1.mp4");
    expect(seg.status).toBe(200); expect(seg.res.headers.get("content-type")).toBe("video/mp4");
    expect((await seg.res.arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect(f.relay.tickets).toHaveLength(1); // the segment belongs to the session the playlist opened
    expect(f.relay.ids("hls")).toHaveLength(1);
    expect((await hls(f.u.front, "Front Entrance", "missing.mp4")).status).toBe(404);
    // An HLS ticket is bound to its transport and path, and nobody else gets in on this reader.
    const cam = f.cam["Front Entrance"], ticket = f.relay.tickets[0];
    expect(f.s.media.admit({ kind: "webrtc", stream: `c_${cam}_wall`, ticket, id: "x" })).toBe(false);
    expect(f.s.media.admit({ kind: "hls", stream: `c_${cam}_focus`, ticket, id: "x" })).toBe(false);
    expect((await hls(null, "Front Entrance", "seg1.mp4")).status).toBe(401);
    expect((await hls(f.u.nobody, "Front Entrance", "seg1.mp4")).status).toBe(404);
    expect(f.relay.ids("hls")).toHaveLength(1);
  });
  it("keeps an HLS stream playing past the ticket's renewal", async () => {
    // A player asks for the top playlist once, then only for media playlists and segments. Those
    // belong to the relay session that first request opened, so renewing the ticket must keep it.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect((await hls(f.u.front, "Front Entrance", "index.m3u8")).status).toBe(200);
      vi.setSystemTime(Date.now() + 26_000);
      expect((await hls(f.u.front, "Front Entrance", "seg1.mp4")).status).toBe(200);
      expect(f.relay.ids("hls")).toHaveLength(1);
      // The renewal re-checked access and issued a new ticket, which the next new session presents.
      const used = new Set(f.relay.tickets);
      expect((await hls(f.u.front, "Front Entrance", "index.m3u8")).status).toBe(200);
      expect(used.has(f.relay.tickets.at(-1)!)).toBe(false);
    } finally { vi.useRealTimers(); }
  });
  it("refuses HLS files once access is revoked, without asking the relay", async () => {
    expect((await hls(f.u.front, "Loading Dock", "index.m3u8")).status).toBe(200);
    const asked = f.relay.tickets.length;
    f.admin.setGrant(f.actor(f.u.admin), { userId: f.u.front }, f.cam["Loading Dock"], false);
    const r = await hls(f.u.front, "Loading Dock", "seg1.mp4");
    expect(r.status).toBe(404); expect(r.text).toBe((await hls(f.u.front, "Server Closet", "seg1.mp4")).text);
    expect((await hls(f.u.front, "Front Entrance", "index.m3u8")).status).toBe(200); // other cameras are unaffected
    f.sessions.revokeUser(f.u.front, "logout");
    expect((await hls(f.u.front, "Front Entrance", "seg1.mp4")).status).toBe(401);
    expect(f.relay.tickets).toHaveLength(asked + 1);
  });
  it("the sweep kicks HLS and WebRTC readers whose access is gone and leaves the others alone", async () => {
    await hls(f.u.front, "Loading Dock", "index.m3u8"); await hls(f.u.front, "Front Entrance", "index.m3u8"); await hls(f.u.upper, "Upper Lounge", "index.m3u8");
    await whep(f.u.front, "Loading Dock"); await whep(f.u.front, "Front Entrance");
    const [hlsDock, hlsEntrance, hlsLounge] = f.relay.ids("hls"), [rtcDock, rtcEntrance] = f.relay.ids("webrtc");
    expect(await f.s.media.sweep()).toEqual({ kicked: 0 }); // nothing changed: everyone stays
    expect(f.relay.kicked).toEqual([]);
    expect((await call(null, "GET", "/ready")).data.liveSessions).toBe(5);

    f.admin.setGrant(f.actor(f.u.admin), { userId: f.u.front }, f.cam["Loading Dock"], false);
    await kicked(hlsDock); await kicked(rtcDock);
    await f.s.media.sweep();
    expect([...f.relay.kicked].sort()).toEqual([hlsDock, rtcDock].sort());
    expect(f.relay.ids("hls")).toEqual([hlsEntrance, hlsLounge]); expect(f.relay.ids("webrtc")).toEqual([rtcEntrance]);
    // The gateway's HLS state for that camera went with it: access given back starts over with a new ticket.
    f.admin.setGrant(f.actor(f.u.admin), { userId: f.u.front }, f.cam["Loading Dock"], true);
    const before = new Set(f.relay.tickets);
    expect((await hls(f.u.front, "Loading Dock", "index.m3u8")).status).toBe(200);
    expect(before.has(f.relay.tickets.at(-1)!)).toBe(false);

    f.sessions.revokeUser(f.u.upper, "logout"); // a session ending stops HLS too
    await kicked(hlsLounge);
    expect(f.relay.kicked).not.toContain(hlsEntrance); expect(f.relay.kicked).not.toContain(rtcEntrance);
  });
  it("kicks a reader the relay admitted without Unifeye, on either transport", async () => {
    await whep(f.u.front, "Front Entrance");
    const a = f.relay.intruder("hls"), b = f.relay.intruder("webrtc");
    expect(await f.s.media.sweep()).toEqual({ kicked: 2 });
    expect([...f.relay.kicked].sort()).toEqual([a, b].sort());
    expect(f.relay.ids("webrtc")).toHaveLength(1);
  });
  it("answers 503 relay_unavailable while the relay is down, and recovers", async () => {
    const live = await whep(f.u.front, "Front Entrance");
    const secret = live.res.headers.get("location")!.split("/").pop();
    expect((await hls(f.u.front, "Loading Dock", "index.m3u8")).status).toBe(200);
    f.relay.down = true;
    for (const r of [await whep(f.u.front, "Loading Dock"), await hls(f.u.front, "Front Entrance", "index.m3u8"), await hls(f.u.front, "Loading Dock", "seg1.mp4"), await call(f.u.front, "PATCH", `/media/live/whep/${secret}`, { raw: "a=candidate" }), await call(f.u.front, "DELETE", `/media/live/whep/${secret}`)]) {
      expect(r.status).toBe(503); expect(r.data.error).toBe("relay_unavailable");
    }
    expect((await whep(f.u.front, "Server Closet")).status).toBe(404); // still nothing to learn about forbidden cameras
    await expect(f.s.media.sweep()).resolves.toEqual({ kicked: 0 }); // a sweep survives the outage
    f.relay.down = false;
    expect((await whep(f.u.front, "Loading Dock")).status).toBe(201);
    expect((await hls(f.u.front, "Front Entrance", "index.m3u8")).status).toBe(200);
  });
  it("/ready reports whether the relay is reachable", async () => {
    const up = await call(null, "GET", "/ready");
    expect(up.status).toBe(200); expect(up.data.relay).toBe(true);
    f.relay.down = true;
    const down = await call(null, "GET", "/ready");
    expect(down.status).toBe(200); expect(down.data.relay).toBe(false); expect(down.data.database).toBe(true);
  });
});

describe("See as staff (authorization preview)", () => {
  const start = async () => (await call(f.u.admin, "POST", "/preview", { body: { userId: f.u.sec } })).data.token as string;
  it("shows the subject's cameras, views and landing while the administrator stays the actor", async () => {
    const before = f.policy.user(f.u.sec)!;
    const pv = await start();
    const me = (await call(f.u.admin, "GET", "/me", { preview: pv })).data;
    expect(me.user.id).toBe(f.u.admin); expect(me.preview.subject.id).toBe(f.u.sec); expect(me.isAdmin).toBe(false);
    expect(f.views.get(me.landing.viewId)!.name).toBe("Perimeter");
    const cams = (await call(f.u.admin, "GET", "/cameras", { preview: pv })).data.cameras.map((c: { name: string }) => c.name);
    expect(cams).toEqual(f.names(f.u.sec));
    // The administrator's own access does not leak into the preview, including on media routes.
    expect((await call(f.u.admin, "GET", `/cameras/${f.cam["Server Closet"]}/snapshot`, { preview: pv })).status).toBe(404);
    expect((await call(f.u.admin, "GET", `/cameras/${f.cam["Server Closet"]}/snapshot?pv=${pv}`)).status).toBe(404);
    expect((await call(f.u.admin, "GET", `/cameras/${f.cam["Server Closet"]}/snapshot`)).status).toBe(200);
    const after = f.policy.user(f.u.sec)!;
    expect(after.lastLoginAt).toBe(before.lastLoginAt); expect(after.version).toBe(before.version);
    expect(f.db.select().from(schema.sessions).all().filter((x) => x.userId === f.u.sec)).toHaveLength(0); // no session for the subject
  });
  it("blocks every mutation and all administration during preview", async () => {
    const pv = await start();
    for (const [m, p, b] of [["PUT", "/preferences", { key: "cols", value: 4 }], ["POST", "/views", { name: "x", type: "dynamic" }], ["PUT", "/defaults", { scope: "personal", viewId: null }], ["PUT", "/admin/grants", { userId: f.u.sec, cameraId: f.cam["Server Closet"], on: true }], ["GET", "/admin/overview", undefined], ["POST", "/preview", { userId: f.u.front }]] as const)
      expect((await call(f.u.admin, m, p, { body: b, preview: pv })).status, `${m} ${p}`).toBe(403);
    expect(f.db.select().from(schema.userPreferences).all()).toHaveLength(0);
  });
  it("rejects forged, foreign and expired contexts instead of falling back to administrator access", async () => {
    const pv = await start();
    expect((await call(f.u.admin, "GET", "/cameras", { preview: "forged-token" })).data.error).toBe("preview_ended");
    expect((await call(f.u.front, "GET", "/cameras", { preview: pv })).status).toBe(409); // another user's session
    expect((await call(f.u.admin, "GET", "/cameras", { preview: pv, session: sess(f.u.admin, true) })).status).toBe(409); // same admin, different session
    expect((await call(f.u.front, "POST", "/preview", { body: { userId: f.u.sec } })).status).toBe(403); // staff cannot start one
    expect((await call(f.u.admin, "POST", "/preview", { body: { userId: f.u.admin } })).status).toBe(403); // only staff can be previewed
    f.db.update(schema.previewContexts).set({ expiresAt: Date.now() - 1 }).run();
    expect((await call(f.u.admin, "GET", "/cameras", { preview: pv })).status).toBe(409);
  });
  it("keeps two tabs with different subjects apart", async () => {
    const a = await start(), b = (await call(f.u.admin, "POST", "/preview", { body: { userId: f.u.front } })).data.token;
    const names = async (pv: string) => (await call(f.u.admin, "GET", "/cameras", { preview: pv })).data.cameras.map((c: { name: string }) => c.name);
    expect(await names(a)).toEqual(f.names(f.u.sec)); expect(await names(b)).toEqual(f.names(f.u.front)); expect(await names(a)).toEqual(f.names(f.u.sec));
  });
  it("ends when the subject is disabled or the administrator loses the role, and audits both identities", async () => {
    const pv = await start();
    await call(f.u.admin, "GET", "/cameras", { preview: pv });
    f.db.update(schema.users).set({ status: "disabled" }).where(eq(schema.users.id, f.u.sec)).run();
    f.policy.invalidate();
    expect((await call(f.u.admin, "GET", "/cameras", { preview: pv })).status).toBe(409);
    const pv2 = (await call(f.u.admin, "POST", "/preview", { body: { userId: f.u.front } })).data.token;
    await call(f.u.admin, "DELETE", "/preview", { preview: pv2 });
    expect((await call(f.u.admin, "GET", "/cameras", { preview: pv2 })).status).toBe(409);
    const log = f.db.select().from(schema.auditLog).all();
    const startRow = log.find((r) => r.action === "preview.start" && r.outcome === "ok")!;
    expect(startRow.actorId).toBe(f.u.admin); expect(startRow.previewSubjectId).toBe(f.u.sec);
    expect(log.some((r) => r.action === "preview.end" && r.previewSubjectId === f.u.sec)).toBe(true);
    expect(log.some((r) => r.action === "preview.exit" && r.previewSubjectId === f.u.front)).toBe(true);
    expect(log.some((r) => r.action === "preview.start" && r.outcome === "denied")).toBe(false);
  });
});

describe("rate limits", () => {
  const from = (address: string) => ({ "x-forwarded-for": address });
  const statuses = async (n: number, fn: () => Promise<{ status: number }>) => { const s = new Set<number>(); for (let i = 0; i < n; i++) s.add((await fn()).status); return [...s]; };
  const playlist = (userId: string, address: string) => call(userId, "GET", `/media/live/${f.cam["Front Entrance"]}/hls/wall/index.m3u8`, { headers: from(address) });

  it("lets a full wall play over HLS: well past the old 600 a minute, in a budget of its own", async () => {
    // Nine tiles at about 60 requests a minute each, plus still images for the rest of the wall.
    expect(await statuses(700, () => playlist(f.u.front, "198.51.100.10"))).toEqual([200]);
    expect((await call(f.u.front, "GET", `/cameras/${f.cam["Front Entrance"]}/snapshot`, { headers: from("198.51.100.10") })).status).toBe(200);
  });
  it("gives still images a budget of their own, sized from the stream limit", async () => {
    const usage = async () => Object.fromEntries((await call(f.u.sec, "GET", "/diagnostics")).data.rate.map((x: { class: string; used: number; limit: number }) => [x.class, x]));
    const before = await usage();
    expect((await call(f.u.sec, "GET", `/cameras/${f.cam["Front Entrance"]}/snapshot`)).status).toBe(200);
    const after = await usage();
    expect(after.stills.used).toBe(before.stills.used + 1);
    expect(after.media.used).toBe(before.media.used);
    expect(after.stills.limit).toBe(maxStreams() * 60);
  });
  it("counts signed-in requests per session, so people behind one address each get the full limit", async () => {
    (config() as { MAX_WALL_STREAMS: number }).MAX_WALL_STREAMS = -1; // 2 streams, so 240 HLS requests a minute
    expect(await statuses(240, () => playlist(f.u.front, "198.51.100.11"))).toEqual([200]);
    expect((await playlist(f.u.front, "198.51.100.11")).status).toBe(429);
    expect((await playlist(f.u.front, "198.51.100.12")).status).toBe(429); // a new address does not reset a session
    expect((await playlist(f.u.sec, "198.51.100.11")).status).toBe(200); // someone else at the same address
    expect((await call(f.u.front, "GET", "/me", { headers: from("198.51.100.11") })).status).toBe(200); // other routes keep their own budget
  });
  it("counts requests without a valid session per address, without blocking people signed in there", async () => {
    expect(await statuses(600, () => call(null, "GET", "/me", { headers: from("198.51.100.13") }))).toEqual([401]);
    expect((await call(null, "GET", "/me", { headers: from("198.51.100.13") })).status).toBe(429);
    expect((await call(f.u.front, "GET", "/me", { headers: from("198.51.100.13") })).status).toBe(200);
    expect((await call(null, "GET", "/me", { headers: from("198.51.100.14") })).status).toBe(401);
  });
  it("takes the client address from the last X-Forwarded-For entry, so a client cannot pick a fresh one", async () => {
    const signIn = (i: number, real: string) => call(null, "GET", "/auth/login", { headers: from(`203.0.113.${i % 250}, ${real}`) });
    let i = 0;
    expect(await statuses(30, () => signIn(++i, "198.51.100.15"))).not.toContain(429); // a different first entry every time
    expect((await signIn(7, "198.51.100.15")).status).toBe(429);
    expect((await signIn(7, "198.51.100.16")).status).not.toBe(429);
  });
});

describe("video straight from the camera", () => {
  const direct = (userId: string, camera: string, body: object) => call(userId, "PUT", `/admin/cameras/${f.cam[camera]}/direct`, { body });
  const whep = (camera: string) => call(f.u.admin, "POST", `/media/live/${f.cam[camera]}/whep?q=focus`, { raw: "v=0 offer" });
  const CAM_SRC = { kind: "rtsp" as const, url: "rtsp://admin:secret@10.0.0.9:554/h264Preview_01_main", retimeAudio: true };

  it("is only for administrators and only for cameras that offer it", async () => {
    expect((await direct(f.u.front, "Roof Terrace", { enabled: true, username: "admin", password: "p" })).status).toBe(403);
    const r = await direct(f.u.admin, "Front Entrance", { enabled: true, username: "admin", password: "p" });
    expect(r.status).toBe(400); expect(r.data.message).toBe("This camera can only stream through the recorder.");
    expect((await call(f.u.admin, "PUT", "/admin/cameras/nope/direct", { body: { enabled: true } })).status).toBe(404);
  });

  it("checks the login with the camera before saving, and never stores or shows the password", async () => {
    const wrong = await direct(f.u.admin, "Roof Terrace", { enabled: true, username: "admin", password: "wrong" });
    expect(wrong.status).toBe(400); expect(wrong.data.message).toBe("The camera didn't accept the username or password.");
    expect(f.db.select().from(schema.cameraDirect).all()).toEqual([]);
    expect((await direct(f.u.admin, "Roof Terrace", { enabled: true, username: "admin", password: "s3cret!" })).status).toBe(200);
    const row = f.db.select().from(schema.cameraDirect).get()!;
    expect(row).toMatchObject({ enabled: true, username: "admin" });
    expect(row.passwordEnc).not.toContain("s3cret");
    const ov = await call(f.u.admin, "GET", "/admin/overview");
    expect(JSON.stringify(ov.data)).not.toContain(row.passwordEnc!);
    expect(ov.data.direct.cameras).toEqual([{ cameraId: f.cam["Roof Terrace"], enabled: true, username: "admin", ownPassword: true }]);
    expect(ov.data.direct.capable.sort()).toEqual([f.cam["Roof Terrace"], f.cam["Parking Lot North"], f.cam["Rear Exit"]].sort());
    const entry = f.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "camera.direct")).get()!;
    expect(entry.detail).toEqual({ enabled: true, ownLogin: true });
    // Turning it off needs no check; the saved login is kept for next time.
    expect((await direct(f.u.admin, "Roof Terrace", { enabled: false })).status).toBe(200);
    expect(f.db.select().from(schema.cameraDirect).get()).toMatchObject({ enabled: false, username: "admin", passwordEnc: row.passwordEnc });
  });

  it("uses the default login when the camera has none of its own", async () => {
    const r = await direct(f.u.admin, "Rear Exit", { enabled: true });
    expect(r.status).toBe(400); expect(r.data.message).toBe("Enter the camera's username and password.");
    Object.assign(config(), { DEFAULT_CAMERA_USERNAME: "admin", DEFAULT_CAMERA_PASSWORD: "dflt" });
    const spy = vi.spyOn(f.adapter, "checkDirect");
    expect((await direct(f.u.admin, "Rear Exit", { enabled: true })).status).toBe(200);
    expect(spy).toHaveBeenCalledWith("mock-12", { username: "admin", password: "dflt" });
    expect(f.db.select().from(schema.cameraDirect).get()).toMatchObject({ enabled: true, username: null, passwordEnc: null });
  });

  it("reads live video from the camera, and falls back to the recorder when the camera fails", async () => {
    const path = `c_${f.cam["Roof Terrace"]}_focus`;
    expect((await direct(f.u.admin, "Roof Terrace", { enabled: true, username: "admin", password: "secret" })).status).toBe(200);
    const src = vi.spyOn(f.adapter, "directSource").mockResolvedValue(CAM_SRC);
    const first = await whep("Roof Terrace");
    expect(first.status).toBe(201); expect(first.res.headers.get("x-video-source")).toBe("camera");
    expect(src).toHaveBeenCalledWith("mock-08", "focus", { username: "admin", password: "secret" });
    expect(f.relay.streams.get(path)).toEqual(CAM_SRC);
    // The camera sends nothing: the attempt fails and the next one goes through the recorder.
    f.relay.whepFailsAfterAdmit = true;
    expect((await whep("Roof Terrace")).status).toBe(502);
    f.relay.whepFailsAfterAdmit = false;
    const fallback = await whep("Roof Terrace");
    expect(fallback.status).toBe(201); expect(fallback.res.headers.get("x-video-source")).toBe("fallback");
    expect(f.relay.streams.get(path)?.kind).toBe("command");
    const hls = await call(f.u.admin, "GET", `/media/live/${f.cam["Roof Terrace"]}/hls/focus/index.m3u8`);
    expect(hls.status).toBe(200); expect(hls.res.headers.get("x-video-source")).toBe("fallback");
    // Saving the settings again tries the camera again.
    expect((await direct(f.u.admin, "Roof Terrace", { enabled: true })).status).toBe(200);
    expect((await whep("Roof Terrace")).status).toBe(201);
    expect(f.relay.streams.get(path)).toEqual(CAM_SRC);
    // Turned off: back to the recorder, without asking the camera.
    src.mockClear();
    expect((await direct(f.u.admin, "Roof Terrace", { enabled: false })).status).toBe(200);
    const off = await whep("Roof Terrace");
    expect(off.status).toBe(201); expect(off.res.headers.get("x-video-source")).toBe("recorder");
    expect(src).not.toHaveBeenCalled();
    expect(f.relay.streams.get(path)?.kind).toBe("command");
  });

  it("is refused while viewing as someone else", async () => {
    const p = await call(f.u.admin, "POST", "/preview", { body: { userId: f.u.front } });
    expect((await call(f.u.admin, "PUT", `/admin/cameras/${f.cam["Roof Terrace"]}/direct`, { body: { enabled: false }, preview: p.data.token })).status).toBe(403);
  });
});

describe("cameras that can't send video on their own", () => {
  const direct = (camera: string, body: object) => call(f.u.admin, "PUT", `/admin/cameras/${f.cam[camera]}/direct`, { body });
  it("never offers it for cameras that only stream through the recorder", async () => {
    const spy = vi.spyOn(f.adapter, "checkDirect");
    for (const name of ["Front Entrance", "Lobby Front Desk", "Server Closet"]) expect((await direct(name, { enabled: true, username: "admin", password: "p" })).status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
    expect(f.db.select().from(schema.cameraDirect).all()).toEqual([]);
  });
  it("uses the recorder when a camera switched on stops offering it, and can still be switched off", async () => {
    expect((await direct("Rear Exit", { enabled: true, username: "admin", password: "p" })).status).toBe(200);
    // The camera is replaced or re-adopted and the recorder no longer reports its own address.
    vi.spyOn(f.adapter, "directSource").mockResolvedValue(null);
    expect((await call(f.u.admin, "POST", `/media/live/${f.cam["Rear Exit"]}/whep?q=wall`, { raw: "v=0 offer" })).status).toBe(201);
    expect(f.relay.streams.get(`c_${f.cam["Rear Exit"]}_wall`)?.kind).toBe("command");
    const row = f.db.select().from(schema.cameras).where(eq(schema.cameras.id, f.cam["Rear Exit"])).get()!;
    f.db.update(schema.cameras).set({ meta: { ...row.meta, direct: false } }).where(eq(schema.cameras.id, row.id)).run(); f.policy.invalidate();
    const ov = await call(f.u.admin, "GET", "/admin/overview");
    expect(ov.data.direct.capable).not.toContain(f.cam["Rear Exit"]);
    expect(ov.data.direct.cameras).toContainEqual(expect.objectContaining({ cameraId: f.cam["Rear Exit"], enabled: true }));
    expect((await direct("Rear Exit", { enabled: true })).status).toBe(400);
    expect((await direct("Rear Exit", { enabled: false })).status).toBe(200);
  });
});

describe("diagnostics", () => {
  const whep = (userId: string, camera: string, o: { preview?: string; session?: { token: string; csrf: string } } = {}) => call(userId, "POST", `/media/live/${f.cam[camera]}/whep?q=wall`, { raw: "v=0 offer", ...o });
  const playlist = (userId: string, camera: string, o: { preview?: string; session?: { token: string; csrf: string } } = {}) => call(userId, "GET", `/media/live/${f.cam[camera]}/hls/wall/index.m3u8`, o);

  it("is refused without a session, like every signed-in route", async () => {
    expect((await call(null, "GET", "/diagnostics")).status).toBe(401);
    expect((await call(null, "GET", "/diagnostics/download")).status).toBe(401);
  });
  it("reports the caller's own session only: its streams, its limits, the server clock", async () => {
    expect((await whep(f.u.front, "Front Entrance")).status).toBe(201);
    expect((await playlist(f.u.front, "Loading Dock")).status).toBe(200);
    expect((await whep(f.u.upper, "Upper Lounge")).status).toBe(201); // someone else
    const before = Date.now(), d = (await call(f.u.front, "GET", "/diagnostics")).data;
    expect(d.serverTime).toBeGreaterThanOrEqual(before);
    expect(d.recorder).toBe("connected"); expect(d.relay).toBe(true); expect(typeof d.version).toBe("string");
    expect(d.streams).toMatchObject({ limit: (config().MAX_WALL_STREAMS + 2) * 2, open: 2, webrtc: 1, hls: 1 });
    expect(d.streams.held.map((x: { cameraId: string }) => x.cameraId).sort()).toEqual([f.cam["Front Entrance"], f.cam["Loading Dock"]].sort());
    const read = d.rate.find((x: { class: string }) => x.class === "read");
    expect(read).toMatchObject({ limit: 1200 }); expect(read.used).toBeGreaterThan(0);
    expect(d.rate.find((x: { class: string }) => x.class === "hls").used).toBe(1);
    expect(Object.keys(d).sort()).toEqual(["commit", "rate", "recorder", "relay", "serverTime", "streams", "turn", "update", "version"]);
    expect(d.turn).toBeNull(); // no relay set up
    // The same person signed in elsewhere is another session, with nothing open.
    const other = (await call(f.u.front, "GET", "/diagnostics", { session: sess(f.u.front, true) })).data;
    expect(other.streams).toMatchObject({ open: 0, webrtc: 0, hls: 0, held: [] });
    expect((await call(f.u.upper, "GET", "/diagnostics")).data.streams).toMatchObject({ open: 1, held: [{ cameraId: f.cam["Upper Lounge"], quality: "wall", kinds: ["webrtc"] }] });
  });
  it("during a preview counts the session's streams but names only cameras the previewed person can see", async () => {
    expect((await whep(f.u.admin, "Server Closet")).status).toBe(201);
    const pv = (await call(f.u.admin, "POST", "/preview", { body: { userId: f.u.front } })).data.token as string;
    expect((await whep(f.u.admin, "Front Entrance", { preview: pv })).status).toBe(201);
    const d = (await call(f.u.admin, "GET", "/diagnostics", { preview: pv })).data;
    expect(d.streams.open).toBe(2);
    expect(d.streams.held.map((x: { cameraId: string }) => x.cameraId)).toEqual([f.cam["Front Entrance"]]);
    expect(JSON.stringify(d)).not.toContain(f.cam["Server Closet"]);
  });
  it("serves a speed-test sample capped on the server, uncached, and only a few a minute", async () => {
    const get = (q = "") => call(f.u.front, "GET", `/diagnostics/download${q}`);
    const big = await get(`?bytes=${1024 ** 3}`);
    expect(big.status).toBe(200);
    expect(big.res.headers.get("cache-control")).toContain("no-store");
    expect((await big.res.arrayBuffer()).byteLength).toBe(SPEED_TEST_MAX_BYTES);
    expect((await (await get("?bytes=1")).res.arrayBuffer()).byteLength).toBe(64 * 1024);
    const plain = await (await get()).res.arrayBuffer();
    expect(plain.byteLength).toBeLessThanOrEqual(SPEED_TEST_MAX_BYTES);
    expect((await (await get("?bytes=nonsense")).res.arrayBuffer()).byteLength).toBe(plain.byteLength);
    for (let i = 4; i < 10; i++) expect((await get("?bytes=65536")).status).toBe(200);
    const refused = await get();
    expect(refused.status).toBe(429); expect(refused.data.error).toBe("rate_limited");
    expect((await call(f.u.sec, "GET", "/diagnostics/download?bytes=65536")).status).toBe(200); // per session
    const usage = (await call(f.u.front, "GET", "/diagnostics")).data.rate.find((x: { class: string }) => x.class === "media");
    expect(usage.used).toBe(11); // counted as media too
  });
});

describe("errors reported by the browser", () => {
  it("logs the error with the signed-in user, cut to size, and needs a session", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const user = f.u.front;
    const r = await call(user, "POST", "/client-error", { body: { message: "x".repeat(900), stack: "at LiveVideo", page: "/", extra: "ignored" } });
    expect(r.status).toBe(200);
    const line = JSON.parse(String(logged.mock.calls.find((c) => String(c[0]).includes("browser error"))?.[0]));
    expect(line).toMatchObject({ level: "warn", userId: user, stack: "at LiveVideo", page: "/" });
    expect(line.message).toHaveLength(500);
    expect(line.extra).toBeUndefined();
    expect((await call(null, "POST", "/client-error", { body: {} })).status).toBe(401);
    expect((await call(user, "POST", "/client-error", { body: {}, csrf: false })).status).toBe(403);
    logged.mockRestore();
  });
});

describe("live connections the browser couldn't make", () => {
  it("logs what the browser saw, cut to size, and needs a session", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const user = f.u.front;
    const body = { cameraId: "cam", quality: "focus", reason: "timed_out", ice: "checking", waitedMs: 4000.4, hidden: true, gathered: ["udp srflx", "udp relay", 7], offered: ["udp host"], agent: "x".repeat(900), extra: "ignored" };
    expect((await call(user, "POST", "/client-webrtc", { body })).status).toBe(200);
    const line = JSON.parse(String(logged.mock.calls.find((c) => String(c[0]).includes("webrtc failed"))?.[0]));
    expect(line).toMatchObject({ level: "warn", userId: user, reason: "timed_out", ice: "checking", waitedMs: 4000, hidden: true, gathered: ["udp srflx", "udp relay"], offered: ["udp host"] });
    expect(line.agent).toHaveLength(300);
    expect(line.extra).toBeUndefined();
    expect((await call(null, "POST", "/client-webrtc", { body: {} })).status).toBe(401);
    expect((await call(user, "POST", "/client-webrtc", { body: {}, csrf: false })).status).toBe(403);
    logged.mockRestore();
  });
});
