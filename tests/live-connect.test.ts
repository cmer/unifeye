import { afterEach, describe, expect, it, vi } from "vitest";
import { candidateFragment, candidateKind, claimLive, dropLive, dropParked, isParked, parkLive, type LiveConn } from "@/ui/live-connect";

afterEach(() => { dropParked(); });

const OFFER = [
  "v=0", "o=- 1 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0 1",
  "m=video 9 UDP/TLS/RTP/SAVPF 96 97", "c=IN IP4 0.0.0.0", "a=ice-ufrag:abcd", "a=ice-pwd:secretsecretsecretsecret", "a=mid:0", "a=recvonly",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111", "c=IN IP4 0.0.0.0", "a=ice-ufrag:abcd", "a=ice-pwd:secretsecretsecretsecret", "a=mid:1", "a=recvonly", "",
].join("\r\n");
const HOST = "candidate:1 1 udp 2122260223 192.168.1.20 54321 typ host generation 0";
const RELAY = "candidate:2 1 udp 41885439 203.0.113.9 50022 typ relay raddr 0.0.0.0 rport 0 generation 0";

describe("sending network addresses after the offer (trickle ICE)", () => {
  it("writes the offer's login and every media section in order, each with its own candidates", () => {
    expect(candidateFragment(OFFER, [{ candidate: HOST, sdpMid: "0" }, { candidate: RELAY, sdpMid: "0" }])).toBe([
      "a=ice-ufrag:abcd", "a=ice-pwd:secretsecretsecretsecret",
      "m=video 9 UDP/TLS/RTP/SAVPF 96 97", "a=mid:0", `a=${HOST}`, `a=${RELAY}`,
      "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=mid:1", "",
    ].join("\r\n"));
  });
  it("puts a candidate under the section it was found for", () => {
    const frag = candidateFragment(OFFER, [{ candidate: RELAY, sdpMid: "1" }]);
    expect(frag.indexOf(RELAY)).toBeGreaterThan(frag.indexOf("a=mid:1"));
    expect(frag.match(/a=candidate/g)).toHaveLength(1);
  });
});

describe("the kind of each network address", () => {
  it("reads the protocol and type from a candidate", () => {
    expect(candidateKind(HOST)).toBe("udp host");
    expect(candidateKind(`a=${RELAY}`)).toBe("udp relay");
    expect(candidateKind("candidate:3 1 TCP 1518280447 10.0.0.2 9 typ host tcptype active")).toBe("tcp host");
    expect(candidateKind("nonsense")).toBeNull();
  });
});

describe("parked live connections", () => {
  const fakeConn = (): LiveConn => ({
    pc: { close: vi.fn() } as unknown as RTCPeerConnection,
    resource: null,
    source: null,
    answeredAt: 0,
    gathered: new Set(),
    offered: new Set(),
  });

  it("aborts an in-flight parked connection when dropped, and preserves abort after claim and re-park", () => {
    const abort = vi.fn();
    const pending = new Promise<LiveConn>(() => {});
    parkLive("cam1", "focus", pending, 10_000, abort);
    const claimed = claimLive("cam1", "focus");
    expect(claimed).toBe(pending);
    expect(abort).not.toHaveBeenCalled();
    parkLive("cam1", "focus", claimed!, 10_000);
    dropLive("cam1", "focus");
    expect(abort).toHaveBeenCalledTimes(1);
    expect(isParked("cam1", "focus")).toBe(false);
  });

  it("drops only the requested quality with dropParked(quality)", async () => {
    const wall = fakeConn(), focus = fakeConn();
    parkLive("cam1", "wall", Promise.resolve(wall), 10_000);
    parkLive("cam2", "focus", Promise.resolve(focus), 10_000);
    dropParked("wall");
    await Promise.resolve();
    expect(isParked("cam1", "wall")).toBe(false);
    expect(isParked("cam2", "focus")).toBe(true);
    expect(wall.pc.close).toHaveBeenCalledTimes(1);
    expect(focus.pc.close).not.toHaveBeenCalled();
    dropParked();
    await Promise.resolve();
    expect(isParked("cam2", "focus")).toBe(false);
    expect(focus.pc.close).toHaveBeenCalledTimes(1);
  });
});
