import { beforeEach, describe, expect, it } from "vitest";
import {
  camerasFor, cameraIdIn, fmtMbps, perStreamMbps, clearDiagnostics, clockOffset, codecName, filterCandidates, formatReport, groupRefusals, inboundVideo, liveTestProblems, mayReleaseHls, median,
  browserRow, isOutdated, parsePlaylist, parseUserAgent, pickTestStream, problemLog, recordProblem, recordRequestFailure, refusalsSince, refusalText, REFUSAL_WINDOW_MS,
  relayRow, relayTransport, routeLabel, transportLabel, selectedPair, shortenPath, verdict, versionRow, type RelayProbe, type Stat,
} from "@/ui/diagnostics";

beforeEach(() => clearDiagnostics());

// A MediaMTX-style answer: one UDP and one TCP host candidate on port 8189, plus a second UDP address.
const ANSWER = [
  "v=0", "o=- 1 1 IN IP4 127.0.0.1", "s=-", "t=0 0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "c=IN IP4 0.0.0.0",
  "a=ice-ufrag:abc", "a=ice-pwd:def",
  "a=candidate:1 1 udp 2130706431 192.0.2.10 8189 typ host",
  "a=candidate:2 1 tcp 1671430143 192.0.2.10 8189 typ host tcptype passive",
  "a=candidate:3 1 UDP 1694498815 198.51.100.7 8190 typ srflx raddr 0.0.0.0 rport 0",
  "a=end-of-candidates", "a=mid:0", "",
].join("\r\n");

describe("filtering ICE candidates to one transport", () => {
  it("keeps only UDP candidates, case-insensitively, and the rest of the SDP as it was", () => {
    const r = filterCandidates(ANSWER, "udp");
    expect(r.kept).toBe(2); expect(r.ports).toEqual([8189, 8190]);
    expect(r.sdp).not.toMatch(/ tcp /);
    expect(r.sdp).toContain("a=end-of-candidates"); expect(r.sdp).toContain("a=ice-pwd:def");
    expect(r.sdp.split("\r\n").length).toBe(ANSWER.split("\r\n").length - 1);
  });
  it("keeps only TCP candidates", () => {
    const r = filterCandidates(ANSWER, "tcp");
    expect(r.kept).toBe(1); expect(r.ports).toEqual([8189]);
    expect(r.sdp).toContain("tcptype passive"); expect(r.sdp).not.toMatch(/ udp /i);
  });
  it("reports none when the server offers no address of that kind, and keeps plain newlines", () => {
    const udpOnly = ANSWER.replace(/\r\n/g, "\n").split("\n").filter((l) => !/ tcp /.test(l)).join("\n");
    const r = filterCandidates(udpOnly, "tcp");
    expect(r.kept).toBe(0); expect(r.sdp).not.toContain("\r\n");
  });
});

describe("HLS playlists", () => {
  it("finds the video playlist in a MediaMTX top playlist and the segments in a media playlist", () => {
    const top = '#EXTM3U\n#EXT-X-VERSION:9\n#EXT-X-INDEPENDENT-SEGMENTS\n\n#EXT-X-MEDIA:TYPE="AUDIO",GROUP-ID="audio",NAME="audio2",AUTOSELECT=YES,DEFAULT=YES,URI="audio2_stream.m3u8"\n\n#EXT-X-STREAM-INF:BANDWIDTH=1200000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1280x720,AUDIO="audio"\nvideo1_stream.m3u8\n';
    expect(parsePlaylist(top)).toEqual({ variants: ["video1_stream.m3u8"], segments: [], init: null });
    const media = '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MAP:URI="abc_video1_init.mp4"\n#EXTINF:1.00000,\nabc_video1_seg7.mp4\n#EXTINF:1.00000,\nabc_video1_seg8.mp4\n';
    expect(parsePlaylist(media)).toEqual({ variants: [], segments: ["abc_video1_seg7.mp4", "abc_video1_seg8.mp4"], init: "abc_video1_init.mp4" });
  });
});

describe("refusals and the problem log", () => {
  it("groups 429s by error code and marks those from HLS requests", () => {
    for (let i = 0; i < 3; i++) recordRequestFailure({ method: "GET", path: "/media/live/0f8a2c4e-1b3d-4f5a-9c7e-123456789abc/hls/wall/index.m3u8", status: 429, code: "rate_limited" });
    for (let i = 0; i < 5; i++) recordRequestFailure({ method: "POST", path: "/media/live/0f8a2c4e-1b3d-4f5a-9c7e-123456789abc/whep?q=wall", status: 429, code: "too_many_streams" });
    recordRequestFailure({ method: "GET", path: "/cameras", status: 500, code: "internal" });
    const groups = groupRefusals(refusalsSince(Date.now() - REFUSAL_WINDOW_MS));
    expect(groups).toEqual([{ code: "too_many_streams", hls: false, count: 5 }, { code: "rate_limited", hls: true, count: 3 }]);
    expect(refusalText(groups)).toBe("5 × too_many_streams · 3 × rate_limited (HLS)");
    expect(problemLog()).toHaveLength(9);
    expect(problemLog()[1]).toMatchObject({ title: "HTTP 429 too_many_streams", method: "POST", path: "/media/live/…/whep", cameraId: "0f8a2c4e-1b3d-4f5a-9c7e-123456789abc" });
  });
  it("forgets refusals older than ten minutes and keeps the newest 50 problems", () => {
    expect(refusalsSince(Date.now() + 1)).toHaveLength(0);
    for (let i = 0; i < 60; i++) recordProblem({ kind: "tile", title: `p${i}` });
    expect(problemLog()).toHaveLength(50); expect(problemLog()[0].title).toBe("p59");
  });
  it("shortens ids in paths and finds the camera in media paths", () => {
    expect(shortenPath("/media/live/whep/aB3dE5fG7hJ9kL1mN3pQ?x=1")).toBe("/media/live/whep/…");
    expect(shortenPath("/media/live/abc/hls/wall/index.m3u8")).toBe("/media/live/abc/hls/wall/index.m3u8");
    expect(cameraIdIn("/api/media/live/cam1/hls/wall/x.mp4")).toBe("cam1");
    expect(cameraIdIn("/cameras/cam2/snapshot")).toBe("cam2");
    expect(cameraIdIn("/media/live/whep/secret")).toBeUndefined(); // a WebRTC session, not a camera
    expect(cameraIdIn("/me")).toBeUndefined();
  });
});

describe("the verdict", () => {
  it("names the most important problem first and the next ones briefly", () => {
    const v = verdict(["webrtc_blocked", "streams_full", "clock_off"], { running: false });
    expect(v).toEqual({ status: "bad", title: "This browser has too many streams open", text: "Close other Unifeye tabs or windows to free some up. Also, WebRTC is blocked and the device clock is off." });
    expect(verdict(["webrtc_blocked"], { running: false })).toEqual({ status: "warn", title: "WebRTC can't get through on this network", text: "Cameras still play over HLS, a few seconds behind." });
  });
  it("says all is well only when the checks have finished", () => {
    expect(verdict([], { running: true }).status).toBe("pending");
    expect(verdict([], { running: false, tookMs: 6200 })).toEqual({ status: "ok", title: "Everything looks good", text: "Checked just now. Took 6 seconds." });
    expect(verdict(["server_unreachable"], { running: true }).title).toBe("Can't reach Unifeye"); // a problem shows at once
  });
  it("flags live test failures instead of reporting everything looks good when WebRTC errors and HLS fails", () => {
    const err = { ok: false, reason: "error" as const };
    const blocked = { ok: false, reason: "blocked" as const };
    const ok = { ok: true };
    const hlsFail = { ok: false, status: 0 };
    const hls429 = { ok: false, status: 429 };

    // Both WebRTC tests errored (e.g. HTTP 502) and HLS timed out: severe verdict, not "Everything looks good".
    const bothFailed = liveTestProblems({ udp: err, tcp: err, hls: hlsFail, relayOnly: false, paused: false });
    expect(bothFailed).toEqual(["live_test_failed"]);
    expect(verdict(bothFailed, { running: false })).toMatchObject({ status: "bad", title: "Live video couldn't start" });

    // WebRTC errored while HLS worked: warning verdict.
    const webrtcErr = liveTestProblems({ udp: err, tcp: err, hls: ok, relayOnly: false, paused: false });
    expect(webrtcErr).toEqual(["webrtc_failed"]);
    expect(verdict(webrtcErr, { running: false })).toMatchObject({ status: "warn", title: "WebRTC couldn't be tested" });

    // Relay-only mode skipped WebRTC (relay down) and HLS also failed: severe verdict.
    expect(liveTestProblems({ udp: { ok: false, reason: "skipped" }, hls: hlsFail, relayOnly: true, paused: false })).toEqual(["live_test_failed"]);

    // Network blocks still produce the network-specific verdicts.
    expect(liveTestProblems({ udp: blocked, tcp: blocked, hls: hlsFail, relayOnly: false, paused: false })).toEqual(["no_live_video"]);
    expect(liveTestProblems({ udp: blocked, tcp: blocked, hls: ok, relayOnly: false, paused: false })).toEqual(["webrtc_blocked"]);
    expect(liveTestProblems({ udp: blocked, tcp: ok, hls: ok, relayOnly: false, paused: false })).toEqual(["webrtc_tcp_only"]);
    expect(liveTestProblems({ udp: ok, tcp: ok, hls: hlsFail, relayOnly: false, paused: false })).toEqual(["hls_failed"]);
    expect(liveTestProblems({ udp: ok, tcp: ok, hls: hls429, relayOnly: false, paused: false })).toEqual([]);
  });
});

describe("numbers", () => {
  it("medians, clock offset, and how many cameras fit in a download speed", () => {
    expect(median([40, 10, 30])).toBe(30); expect(median([1, 2, 3, 4])).toBe(2.5); expect(median([])).toBeNaN();
    expect(clockOffset(1_000_000, 1_000_900, 1_001_100)).toBe(1000); // this device is a second ahead
    expect(perStreamMbps([])).toBe(2); expect(perStreamMbps([0.05, 0.1])).toBe(1); expect(perStreamMbps([3, 5])).toBe(4);
    expect(fmtMbps(0.0812)).toBe("81 kbps"); expect(fmtMbps(4.13)).toBe("4.1 Mbps"); expect(fmtMbps(2663.4)).toBe("2,663 Mbps");
    expect(camerasFor(84, 2)).toBe(31); expect(camerasFor(6, 2)).toBe(2); expect(camerasFor(1, 2)).toBe(0); expect(camerasFor(10, 0)).toBe(0);
  });
});

describe("user agents", () => {
  it("names common browsers and systems, and leaves out what it doesn't know", () => {
    expect(parseUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36")).toEqual({ browser: "Chrome 142", os: "macOS" });
    expect(parseUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0")).toEqual({ browser: "Edge 141", os: "Windows" });
    expect(parseUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1")).toEqual({ browser: "Safari 18.1", os: "iOS 18.1" });
    expect(parseUserAgent("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0")).toEqual({ browser: "Firefox 133", os: "Linux" });
    expect(parseUserAgent("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36")).toEqual({ browser: "Chrome 142", os: "Android 14" });
    expect(parseUserAgent("curl/8.4.0")).toEqual({ browser: null, os: null });
  });
});

describe("the Browser row", () => {
  const SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
  const ok = { ua: SAFARI, webrtc: true, mse: true, nativeHls: true, autoplay: "allowed" as const };

  it("is green when live video can play and start on its own", () => {
    expect(browserRow({ ...ok, network: "Wi-Fi" })).toMatchObject({ status: "ok", value: "Safari 18.1 · macOS", detail: "Wi-Fi", problems: [] });
  });
  it("waits for the autoplay test, and an unclear answer is not a problem", () => {
    expect(browserRow({ ...ok, autoplay: undefined }).status).toBe("pending");
    expect(browserRow({ ...ok, autoplay: "unknown" })).toMatchObject({ status: "ok", problems: [] });
  });
  it("is amber when video can't start on its own", () => {
    expect(browserRow({ ...ok, autoplay: "blocked" })).toMatchObject({ status: "warn", detail: "Video can't start on its own.", problems: ["autoplay_blocked"] });
  });
  it("is red with neither WebRTC nor any way to play HLS", () => {
    expect(browserRow({ ...ok, webrtc: false, mse: false, nativeHls: false })).toMatchObject({ status: "bad", problems: ["browser_unsupported"] });
    expect(browserRow({ ...ok, webrtc: false, mse: false }).status).toBe("ok");
  });
  it("is amber for an old browser", () => {
    const old = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.0.0 Safari/537.36";
    expect(browserRow({ ...ok, ua: old })).toMatchObject({ status: "warn", problems: ["browser_outdated"] });
  });
  it("judges age by the browser, or by the system on iPhone and iPad, and never guesses", () => {
    expect(isOutdated({ browser: "Chrome 142", os: "macOS" })).toBe(false);
    expect(isOutdated({ browser: "Firefox 115", os: "Windows" })).toBe(true);
    expect(isOutdated({ browser: "Safari 16.6", os: "macOS" })).toBe(true);
    expect(isOutdated({ browser: "Chrome 142", os: "iOS 16.7" })).toBe(true); // Chrome on an old iPhone still runs old Safari
    expect(isOutdated({ browser: "Safari 18.1", os: "iOS 18.1" })).toBe(false);
    expect(isOutdated({ browser: null, os: "Linux" })).toBe(false);
  });
});

describe("WebRTC statistics", () => {
  const stats = (bytes: number, ts: number): Stat[] => [
    { type: "transport", id: "T1", selectedCandidatePairId: "CP1" },
    { type: "candidate-pair", id: "CP1", localCandidateId: "L1", remoteCandidateId: "R1", currentRoundTripTime: 0.004, state: "succeeded", nominated: true },
    { type: "local-candidate", id: "L1", protocol: "udp", candidateType: "host" },
    { type: "remote-candidate", id: "R1", protocol: "udp", candidateType: "host", port: 8189, address: "192.0.2.10" },
    { type: "codec", id: "C1", mimeType: "video/H264" },
    { type: "inbound-rtp", id: "V1", kind: "video", codecId: "C1", bytesReceived: bytes, timestamp: ts, framesPerSecond: 25, frameWidth: 1920, frameHeight: 1080, packetsLost: 1, packetsReceived: 999, jitter: 0.003 },
  ];
  it("reads the selected route and the incoming video", () => {
    expect(selectedPair(stats(0, 0))).toEqual({ protocol: "udp", localType: "host", remoteType: "host", relayProtocol: undefined, port: 8189, address: "192.0.2.10", rttMs: 4 });
    const v = inboundVideo(stats(1_512_500, 2000), stats(1_000_000, 1000))!;
    expect(v).toMatchObject({ codec: "H.264", width: 1920, height: 1080, fps: 25, mbps: 4.1, lossPct: 0.1 });
    expect(v.jitterMs).toBeCloseTo(3);
    expect(inboundVideo(stats(5, 1), null)!.mbps).toBeUndefined();
  });
  it("reports how long frames were held before showing, between two samples", () => {
    const held = (delay: number, shown: number): Stat[] => [{ type: "inbound-rtp", id: "V1", kind: "video", jitterBufferDelay: delay, jitterBufferEmittedCount: shown }];
    expect(inboundVideo(held(130, 125), held(100, 100))!.heldMs).toBeCloseTo(1200); // 30 s over 25 frames
    expect(inboundVideo(held(50, 100), null)!.heldMs).toBeCloseTo(500); // one sample: since the stream started
    expect(inboundVideo(held(100, 100), held(100, 100))!.heldMs).toBeUndefined(); // nothing shown in between
    expect(inboundVideo(stats(5, 1), null)!.heldMs).toBeUndefined(); // a browser that does not report it
  });
  it("falls back to the nominated pair when there is no transport report (Firefox)", () => {
    const s = stats(0, 0).filter((x) => x.type !== "transport");
    expect(selectedPair(s)?.port).toBe(8189);
    expect(selectedPair([])).toBeNull();
  });
  it("names codecs from WebRTC and HLS strings", () => {
    expect(codecName("video/H265")).toBe("H.265"); expect(codecName("hvc1.1.6.L120.90")).toBe("H.265"); expect(codecName("avc1.640028")).toBe("H.264"); expect(codecName(undefined)).toBeUndefined();
  });
});

describe("choosing the stream to test", () => {
  const cams = [{ id: "a", online: true, hasLive: true }, { id: "b", online: true, hasLive: true }, { id: "off", online: false, hasLive: true }];
  it("prefers a stream this session already holds, so the test takes no extra slot", () => {
    expect(pickTestStream(cams, [{ cameraId: "off", quality: "wall" }, { cameraId: "b", quality: "focus" }], [])).toEqual({ cameraId: "b", quality: "focus", alreadyOpen: true });
    expect(pickTestStream(cams, [], [{ cameraId: "b", quality: "wall" }])).toEqual({ cameraId: "b", quality: "wall", alreadyOpen: true });
    expect(pickTestStream(cams, [], [])).toEqual({ cameraId: "a", quality: "wall", alreadyOpen: false });
    expect(pickTestStream([cams[2]], [], [])).toBeNull();
  });
  it("avoids a tile that is struggling to connect when a playing tile or another camera is available", () => {
    // Wall with one connecting tile and one playing tile: pick the playing tile.
    expect(pickTestStream(cams, [{ cameraId: "a", quality: "wall" }], [{ cameraId: "a", quality: "wall", state: "connecting" }, { cameraId: "b", quality: "wall", state: "playing" }])).toEqual({ cameraId: "b", quality: "wall", alreadyOpen: true });
    // Single camera page stuck connecting (already holding a focus slot): test another online camera instead.
    expect(pickTestStream(cams, [{ cameraId: "a", quality: "focus" }], [{ cameraId: "a", quality: "focus", state: "connecting" }])).toEqual({ cameraId: "b", quality: "wall", alreadyOpen: false });
    // Only one online camera and it is struggling: still fall back to it.
    expect(pickTestStream([cams[0]], [{ cameraId: "a", quality: "focus" }], [{ cameraId: "a", quality: "focus", state: "connecting" }])).toEqual({ cameraId: "a", quality: "focus", alreadyOpen: true });
  });
  it("releases an HLS stream only if the test opened it and no tile here has started it since", () => {
    expect(mayReleaseHls({ cameraId: "a", quality: "wall", alreadyOpen: true }, [])).toBe(false);
    expect(mayReleaseHls({ cameraId: "a", quality: "wall", alreadyOpen: false }, [{ cameraId: "a", quality: "wall" }])).toBe(false);
    expect(mayReleaseHls({ cameraId: "a", quality: "wall", alreadyOpen: false }, [{ cameraId: "a", quality: "focus" }])).toBe(true);
  });
});

describe("the report", () => {
  it("has everything shown plus the technical detail, as plain text", () => {
    recordRequestFailure({ method: "POST", path: "/media/live/cam1/whep", status: 429, code: "too_many_streams", requestId: "8f3a1c00-aaaa" });
    const text = formatReport({
      at: Date.UTC(2026, 10, 18, 14, 41), verdict: verdict(["refused"], { running: false }),
      sections: [{ title: "Live video", rows: [{ id: "udp", label: "WebRTC over UDP", status: "bad", value: "Blocked", detail: "No reply from port 8189 after 5.0 s · ICE failed", tech: ["reason blocked"] }] }],
      playing: [{ name: "Front door", value: "HLS · from recorder", detail: "6 s behind", tech: ["quality wall"] }],
      problems: problemLog(), cameraName: (id) => (id === "cam1" ? "Front door" : undefined), device: { userAgent: "UA/1.0", extra: ["Page: cams.example"] },
    });
    expect(text).toContain("Checked: 2026-11-18T14:41:00.000Z");
    expect(text).toContain("The server turned some requests away.");
    expect(text).toContain("WebRTC over UDP: Blocked [problem]\n  No reply from port 8189 after 5.0 s · ICE failed\n  reason blocked");
    expect(text).toContain("Front door: HLS · from recorder\n  6 s behind\n  quality wall");
    expect(text).toMatch(/Front door: HTTP 429 too_many_streams\n {2}POST \/media\/live\/cam1\/whep · request 8f3a1c00-aaaa/);
    expect(text).toContain("User agent: UA/1.0\nPage: cams.example");
  });
});

describe("the Version row", () => {
  const base = { version: "0.3.0", commit: "cf62c23aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
  const u = (state: "current" | "behind" | "unknown" | "off", latest: string | null = null, behindBy: number | null = null) => ({ state, latest, behindBy, checkedAt: null });
  it("is green on the newest version and shows a short commit", () => {
    expect(versionRow({ ...base, update: u("current", "v0.3.0", 0) })).toMatchObject({ status: "ok", value: "Unifeye 0.3.0 \u00b7 cf62c23", detail: "Up to date" });
  });
  it("is amber when something newer exists, naming the release when there is one", () => {
    expect(versionRow({ ...base, update: u("behind", "v0.4.0", 12) })).toMatchObject({ status: "warn", detail: "Version 0.4.0 is available \u00b7 12 changes behind" });
    expect(versionRow({ ...base, update: u("behind", null, 1) })).toMatchObject({ status: "warn", detail: "A newer version is available \u00b7 1 change behind" });
    expect(versionRow({ ...base, update: u("behind", "v0.4.0") })).toMatchObject({ status: "warn", detail: "Version 0.4.0 is available" });
  });
  it("takes no colour when nobody knows, and leaves the commit out when there is none", () => {
    expect(versionRow({ version: "0.3.0", commit: null, update: u("unknown") })).toMatchObject({ status: "info", value: "Unifeye 0.3.0", detail: "Couldn\u2019t check for a newer version" });
    expect(versionRow({ ...base, update: u("off") }).detail).toBeUndefined();
  });
});

describe("the Video relay row", () => {
  const UDP = "turn:turn.example.com:3478?transport=udp", TCP = "turn:turn.example.com:3478?transport=tcp", TLS = "turns:turn.example.com:443?transport=tcp";
  const probe = (url: string, ok: boolean, ms = 80, error?: string): RelayProbe => ({ url, ok, ms, ...(error ? { error } : {}) });
  const up = { answering: true, relayOnly: false };
  it("names the way each address is reached", () => {
    expect([UDP, TCP, TLS].map(relayTransport)).toEqual(["UDP", "TCP", "TLS"]);
  });
  it("is left out when there is no relay", () => {
    expect(relayRow(null, null)).toBeNull();
    expect(relayRow(undefined, null)).toBeNull();
    expect(relayRow([], up)).toBeNull();
  });
  it("waits for the browser's check", () => {
    expect(relayRow(undefined, up)!.row.status).toBe("pending");
  });
  it("lists every way through when they all work", () => {
    const r = relayRow([probe(UDP, true, 40), probe(TCP, true, 60), probe(TLS, true, 120)], up)!;
    expect(r.row).toMatchObject({ status: "ok", value: "Reachable over UDP, TCP and TLS", detail: "Answered in 120 ms" });
    expect(r.problems).toEqual([]);
  });
  it("says when only TLS gets through", () => {
    const r = relayRow([probe(UDP, false, 5000, "701 STUN host lookup received error."), probe(TCP, false, 5000), probe(TLS, true, 300)], up)!;
    expect(r.row.status).toBe("ok");
    expect(r.row.value).toBe("Reachable over TLS");
    expect(r.row.detail).toContain("UDP is blocked here");
    expect(r.row.tech!.join("\n")).toContain("701 STUN host lookup");
  });
  it("names a way that didn't work, such as TLS with a bad certificate", () => {
    expect(relayRow([probe(UDP, true, 40), probe(TCP, true, 60), probe(TLS, false, 5000)], up)!.row).toMatchObject({ status: "ok", value: "Reachable over UDP and TCP", detail: "Answered in 60 ms · Not over TLS" });
  });
  it("labels a relayed connection as going through the relay", () => {
    expect(routeLabel({ localType: "relay", remoteType: "srflx", relayProtocol: "tls", protocol: "udp" } as never)).toBe("through the relay (TLS)");
    expect(transportLabel({ localType: "relay", protocol: "udp" } as never)).toBe("relay");
    expect(routeLabel({ localType: "host", remoteType: "host", protocol: "udp" } as never)).toBe("direct (host)");
    expect(transportLabel({ localType: "host", protocol: "tcp" } as never)).toBe("TCP");
  });
  it("blames the network when the browser can't reach a relay that answers Unifeye", () => {
    const r = relayRow([probe(UDP, false, 5000), probe(TLS, false, 5000)], up)!;
    expect(r.row).toMatchObject({ status: "bad", value: "Can't reach it from here" });
    expect(r.problems).toEqual(["turn_unreachable"]);
  });
  it("says the relay is down when Unifeye's own check fails", () => {
    expect(relayRow([probe(UDP, false, 5000)], { answering: false, relayOnly: true })!).toMatchObject({ row: { status: "bad", value: "Not answering" }, problems: ["turn_down"] });
    expect(relayRow([probe(UDP, true)], { answering: false, relayOnly: false })!.row.detail).toBe("This browser can reach it, but Unifeye can't.");
  });
  it("still reports what the browser found if the server's answer is missing", () => {
    expect(relayRow([probe(UDP, true)], undefined)!.row.status).toBe("ok");
  });
  it("puts a relay problem ahead of the WebRTC one it causes", () => {
    expect(verdict(["webrtc_blocked", "turn_unreachable"], { running: false }).title).toBe("This network blocks the video relay");
  });
});
