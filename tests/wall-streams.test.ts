import { describe, expect, it } from "vitest";
import { nextPlayIds } from "@/ui/wall-streams";

const cams = Array.from({ length: 15 }, (_, i) => `c${i + 1}`);

describe("wall stream selection while scrolling", () => {
  it("plays the first max visible tiles plus hovered extras when settled", () => {
    expect(nextPlayIds({ shown: cams, visible: cams.slice(0, 12), extra: ["c14"], max: 9, scrollKept: null }))
      .toEqual([...cams.slice(0, 9), "c14"]);
  });

  it("drops off-screen tiles immediately while scrolling and defers newly visible rows", () => {
    const beforeScroll = cams.slice(0, 9);
    // Scrolled down one row: c1..c3 left the screen, c10..c12 entered.
    expect(nextPlayIds({ shown: cams, visible: cams.slice(3, 12), extra: [], max: 9, scrollKept: beforeScroll }))
      .toEqual(cams.slice(3, 9));
    // Scrolled all the way past the original rows: nothing starts until scrolling pauses.
    expect(nextPlayIds({ shown: cams, visible: cams.slice(9, 15), extra: [], max: 9, scrollKept: beforeScroll }))
      .toEqual([]);
  });

  it("starts the final visible tiles once scrolling settles", () => {
    expect(nextPlayIds({ shown: cams, visible: cams.slice(9, 15), extra: [], max: 9, scrollKept: null }))
      .toEqual(cams.slice(9, 15));
  });

  it("keeps a hovered tile that was already playing while it stays on screen", () => {
    const beforeScroll = [...cams.slice(0, 9), "c10"];
    expect(nextPlayIds({ shown: cams, visible: cams.slice(3, 9), extra: ["c10"], max: 9, scrollKept: beforeScroll }))
      .toEqual([...cams.slice(3, 9), "c10"]);
  });
});
