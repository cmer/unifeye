import { describe, expect, it } from "vitest";
import { UnifiProtectAdapter } from "../src/server/protect/unifi";

/** A recorder with `n` motion events per camera, one a minute, answering the private events query. */
function recorder(cameras: string[], n: number, o: { refuseFilter?: boolean; refuseLoiter?: boolean } = {}) {
  const all = cameras.flatMap((cam, c) => Array.from({ length: n }, (_, i) => ({ id: `${cam}-${i}`, type: "motion", start: 1_000_000 + i * 60_000 + c, end: 1_000_000 + i * 60_000 + c + 5000, camera: cam })));
  const paths: string[] = [];
  const adapter = new UnifiProtectAdapter("nvr", { host: "nvr.test", username: "u", password: "p", verifyTls: true });
  (adapter as unknown as { get: (p: string) => Promise<unknown> }).get = async (path: string) => {
    paths.push(path);
    const q = new URL(path, "https://x").searchParams, want = q.getAll("cameras");
    if ((want.length && o.refuseFilter) || (o.refuseLoiter && q.getAll("types").includes("smartDetectLoiterZone"))) return { statusCode: 400, json: () => ({}) };
    const rows = all.filter((e) => e.start >= Number(q.get("start")) && e.start <= Number(q.get("end")) && (!want.length || want.includes(e.camera)))
      .sort((a, b) => b.start - a.start).slice(0, Number(q.get("limit")));
    return { statusCode: 200, json: () => rows };
  };
  return { adapter, paths };
}

describe("UniFi events", () => {
  it("asks for the requested camera only and reaches the start of a busy day", async () => {
    // Twelve busy cameras would use up the page budget long before the morning without a filter.
    const cams = Array.from({ length: 12 }, (_, i) => `cam${i}`), { adapter, paths } = recorder(cams, 600);
    const out = await adapter.listEvents({ protectCameraIds: ["cam3"], fromMs: 0, toMs: 1e12, limit: 1000 });
    expect(out).toHaveLength(600);
    expect(out.every((e) => e.protectCameraId === "cam3")).toBe(true);
    expect(out.at(-1)!.id).toBe("cam3-0");
    expect(paths.every((p) => p.includes("&cameras=cam3"))).toBe(true);
  });

  it("falls back to filtering locally when the recorder refuses the camera filter", async () => {
    const { adapter, paths } = recorder(["a", "b"], 30, { refuseFilter: true });
    const out = await adapter.listEvents({ protectCameraIds: ["a"], fromMs: 0, toMs: 1e12, limit: 100 });
    expect(out).toHaveLength(30);
    expect(out.every((e) => e.protectCameraId === "a")).toBe(true);
    const tried = paths.filter((p) => p.includes("cameras=")).length;
    await adapter.listEvents({ protectCameraIds: ["a"], fromMs: 0, toMs: 1e12, limit: 100 });
    expect(paths.filter((p) => p.includes("cameras=")).length).toBe(tried); // remembered, not retried every time
  });

  it("sees the thumbnail of a finished event in the shape the recorder sends", async () => {
    const adapter = new UnifiProtectAdapter("nvr", { host: "nvr.test", username: "u", password: "p", verifyTls: true });
    const rows = [
      { id: "done", type: "motion", start: 1000, end: 2000, camera: "a", thumbnail: "e-done" },
      { id: "open", type: "motion", start: 3000, end: null, camera: "a", thumbnail: "e-open" },
      { id: "none", type: "motion", start: 4000, end: 5000, camera: "a", thumbnail: null },
    ];
    (adapter as unknown as { get: () => Promise<unknown> }).get = async () => ({ statusCode: 200, json: () => rows });
    const out = await adapter.listEvents({ protectCameraIds: ["a"], fromMs: 0, toMs: 1e12, limit: 100 });
    expect(Object.fromEntries(out.map((e) => [e.id, e.hasThumbnail]))).toEqual({ done: true, open: false, none: false });
  });

  it("asks for lingering events, and stops asking when the recorder refuses them", async () => {
    const plain = recorder(["a"], 3);
    await plain.adapter.listEvents({ protectCameraIds: ["a"], fromMs: 0, toMs: 1e12, limit: 100 });
    expect(plain.paths[0]).toContain("types=smartDetectLoiterZone");

    const { adapter, paths } = recorder(["a", "b"], 30, { refuseLoiter: true });
    expect(await adapter.listEvents({ protectCameraIds: ["a"], fromMs: 0, toMs: 1e12, limit: 100 })).toHaveLength(30);
    await adapter.listEvents({ protectCameraIds: ["a"], fromMs: 0, toMs: 1e12, limit: 100 });
    expect(paths.filter((p) => p.includes("smartDetectLoiterZone"))).toHaveLength(1); // remembered
    expect(paths.every((p) => p.includes("&cameras=a"))).toBe(true); // the camera filter was not given up
  });

  it("gives up the camera filter, not lingering events, when only the filter is refused", async () => {
    const { adapter, paths } = recorder(["a", "b"], 5, { refuseFilter: true });
    await adapter.listEvents({ protectCameraIds: ["a"], fromMs: 0, toMs: 1e12, limit: 100 });
    await adapter.listEvents({ protectCameraIds: ["a"], fromMs: 0, toMs: 1e12, limit: 100 });
    expect(paths.at(-1)).toContain("smartDetectLoiterZone");
    expect(paths.at(-1)).not.toContain("cameras=");
  });

  describe("what was detected", () => {
    const adapter = new UnifiProtectAdapter("nvr", { host: "nvr.test", username: "u", password: "p", verifyTls: true });
    const rows = [
      { id: "both", type: "smartDetectZone", smartDetectTypes: ["person", "package"] },
      { id: "order", type: "smartDetectLine", smartDetectTypes: ["vehicle", "licensePlate"] },
      { id: "face", type: "smartDetectZone", smartDetectTypes: ["face"] },
      { id: "smoke", type: "smartAudioDetect", smartDetectTypes: ["alrmSmoke"] },
      { id: "smokeco", type: "smartAudioDetect", smartDetectTypes: ["smoke_cmonx"] },
      { id: "glass", type: "smartAudioDetect", smartDetectTypes: ["alrmGlassBreak"] },
      { id: "bark", type: "smartAudioDetect", smartDetectTypes: ["bark"] },
      { id: "newsound", type: "smartAudioDetect", smartDetectTypes: ["alrmSomethingNew"] },
      { id: "newthing", type: "smartDetectZone", smartDetectTypes: ["hovercraft"] },
      { id: "linger", type: "smartDetectLoiterZone", smartDetectTypes: ["person"] },
      { id: "motion", type: "motion" },
    ].map((r, i) => ({ ...r, start: 1000 + i, end: 2000 + i, camera: "a" }));
    (adapter as unknown as { get: () => Promise<unknown> }).get = async () => ({ statusCode: 200, json: () => rows });
    const list = (types?: string[]) => adapter.listEvents({ protectCameraIds: ["a"], fromMs: 0, toMs: 1e12, limit: 100, types: types as never });

    it("keeps everything, most telling first", async () => {
      const by = Object.fromEntries((await list()).map((e) => [e.id, { type: e.type, types: e.types }]));
      expect(by).toEqual({
        both: { type: "package", types: ["package", "person"] },
        order: { type: "licensePlate", types: ["licensePlate", "vehicle"] },
        face: { type: "face", types: ["face"] },
        smoke: { type: "smokeAlarm", types: ["smokeAlarm"] },
        smokeco: { type: "smokeAlarm", types: ["smokeAlarm", "coAlarm"] },
        glass: { type: "glassBreak", types: ["glassBreak"] },
        bark: { type: "bark", types: ["bark"] },
        newsound: { type: "audio", types: ["audio"] },
        newthing: { type: "other", types: ["other"] },
        linger: { type: "person", types: ["person", "loiter"] },
        motion: { type: "motion", types: ["motion"] },
      });
    });

    it("filters on any detected type, and on any sound", async () => {
      expect((await list(["person"])).map((e) => e.id).sort()).toEqual(["both", "linger"]);
      expect((await list(["audio"])).map((e) => e.id).sort()).toEqual(["bark", "glass", "newsound", "smoke", "smokeco"]);
      expect((await list(["coAlarm"])).map((e) => e.id)).toEqual(["smokeco"]);
    });
  });

  it("lists what each camera can detect, sounds and lingering included", async () => {
    const adapter = new UnifiProtectAdapter("nvr", { host: "nvr.test", username: "u", password: "p", verifyTls: true });
    const cam = (id: string, extra: object) => ({ name: id, isOnline: true, config: { id, isAdopted: true, channels: [], ...extra } });
    const cameras = [
      cam("full", { featureFlags: { smartDetectTypes: ["person", "face", "licensePlate"], smartDetectAudioTypes: ["alrmSmoke", "alrmSiren"] }, smartDetectLoiterZones: [{}] }),
      cam("plain", { featureFlags: { smartDetectTypes: [], smartDetectAudioTypes: [] }, smartDetectLoiterZones: [] }),
    ];
    (adapter as unknown as { c: () => Promise<unknown> }).c = async () => ({ cameras });
    const by = Object.fromEntries((await adapter.listCameras()).map((c) => [c.protectId, c.eventTypes]));
    expect(by.full).toEqual(["motion", "person", "face", "licensePlate", "smokeAlarm", "siren", "audio", "loiter"]);
    expect(by.plain).toEqual(["motion"]);
  });
});
