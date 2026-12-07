import { describe, expect, it } from "vitest";
import { UnifiProtectAdapter } from "../src/server/protect/unifi";
import type { ProtectCamera } from "../src/server/protect/types";

describe("UniFi recorded ranges", () => {
  it("lists footage past the camera's reported recording end, which the recorder can leave behind", async () => {
    const now = Date.now(), H = 3600_000, from = now - 10 * H;
    const adapter = new UnifiProtectAdapter("nvr", { host: "nvr.test", username: "u", password: "p", verifyTls: true });
    const cam = { protectId: "cam", name: "Cam", online: true, eventTypes: [], streams: [], recordingStartMs: now - 48 * H, recordingEndMs: now - 8 * H } as ProtectCamera;
    Object.assign(adapter, {
      listCameras: async () => [cam],
      recordedSegments: async () => [[from, now - 4 * H], [now - 3 * H, now - 2 * H]],
    });
    const r = await adapter.recordingRanges("cam", from, now);
    expect(r.precision).toBe("exact");
    // Both stretches, well past the reported end, and the last few minutes, which may not be listed yet.
    expect(r.ranges.map(([a]) => a)).toEqual([from, expect.any(Number), now - 5 * 60_000]);
    expect(r.ranges[1][0]).toBeLessThan(now - 3 * H);
    expect(r.ranges[1][1]).toBeGreaterThan(now - 2 * H);
  });
});
