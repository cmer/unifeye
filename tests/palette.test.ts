import { describe, expect, it } from "vitest";
import { zonedToUtc } from "@/ui/api";
import { matchScore, parseWhen, rank } from "@/ui/palette";
import { bump, placeKey } from "@/ui/recent";

/** The command palette's matching and its reading of dates and times (`src/ui/palette.ts`). */

const tz = "America/Toronto";
// Friday 4 December 2026, 14:30 in Toronto.
const now = zonedToUtc(2026, 12, 4, 14, 30, 0, tz);
const at = (y: number, m: number, d: number, h = 0, mi = 0, s = 0) => zonedToUtc(y, m, d, h, mi, s, tz);
const when = (q: string, dayFirst = false) => parseWhen(q, now, tz, { dayFirst });

describe("matching names", () => {
  it("puts the start of a name first, then word starts, then letters inside, then initials", () => {
    const items = ["Back yard", "Garage door", "Front door", "Door camera", "Dock"].map((name) => ({ name }));
    expect(rank(items, "door").map((x) => x.name)).toEqual(["Door camera", "Garage door", "Front door"]);
    expect(rank(items, "fd").map((x) => x.name)).toEqual(["Front door"]);
    expect(rank(items, "front do").map((x) => x.name)).toEqual(["Front door"]);
    expect(rank(items, "").map((x) => x.name)).toEqual(items.map((x) => x.name));
  });

  it("needs every word to match", () => {
    expect(matchScore("Front door", "front yard")).toBe(0);
    expect(matchScore("Front door", "FRONT")).toBeGreaterThan(matchScore("Front door", "ont"));
  });
});

describe("reading a date or time", () => {
  it("leaves plain names alone", () => {
    expect(when("front door")).toBeNull();
    expect(when("gate 3")).toBeNull();
    expect(when("2026")).toBeNull();
  });

  it("reads a time as the latest one that has happened", () => {
    expect(when("9am")).toMatchObject({ ms: at(2026, 12, 4, 9), rest: "", hasTime: true, strong: true });
    expect(when("3 pm")?.ms).toBe(at(2026, 12, 3, 15));
    expect(when("3:15pm")?.ms).toBe(at(2026, 12, 3, 15, 15));
    expect(when("14:05")?.ms).toBe(at(2026, 12, 4, 14, 5));
    expect(when("14:05:09")).toMatchObject({ ms: at(2026, 12, 4, 14, 5, 9), hasSeconds: true });
    expect(when("15h30")?.ms).toBe(at(2026, 12, 3, 15, 30));
    expect(when("8h")).toMatchObject({ ms: at(2026, 12, 4, 8), hasSeconds: false });
    expect(when("noon")?.ms).toBe(at(2026, 12, 4, 12));
    expect(when("midnight")?.ms).toBe(at(2026, 12, 4, 0));
    expect(when("13pm")).toBeNull();
  });

  it("reads days, with or without a time", () => {
    expect(when("today")).toMatchObject({ ms: at(2026, 12, 4), hasTime: false });
    expect(when("yesterday 9:30pm")?.ms).toBe(at(2026, 12, 3, 21, 30));
    expect(when("today 6pm")).toMatchObject({ ms: at(2026, 12, 4, 18), future: true });
    expect(when("monday")?.ms).toBe(at(2026, 11, 30));
    expect(when("friday 2pm")?.ms).toBe(at(2026, 12, 4, 14));
    expect(when("friday 5pm")?.ms).toBe(at(2026, 11, 27, 17));
    expect(when("dec 3 8am")?.ms).toBe(at(2026, 12, 3, 8));
    expect(when("3rd december, 2025")?.ms).toBe(at(2025, 12, 3));
    expect(when("dec 25")?.ms).toBe(at(2025, 12, 25));
    expect(when("2026-11-02 07:00")?.ms).toBe(at(2026, 11, 2, 7));
    expect(when("feb 30")).toBeNull();
  });

  it("reads slashed dates in the browser's order", () => {
    expect(when("11/2")?.ms).toBe(at(2026, 11, 2));
    expect(when("2/11", true)?.ms).toBe(at(2026, 11, 2));
    expect(when("11/2/25")?.ms).toBe(at(2025, 11, 2));
    expect(when("13/2")).toBeNull();
  });

  it("reads times ago", () => {
    expect(when("2h ago")?.ms).toBe(now - 7_200_000);
    expect(when("10 min ago")?.ms).toBe(now - 600_000);
    expect(when("-90m")?.ms).toBe(now - 5_400_000);
  });

  it("keeps the other words to find a camera or view", () => {
    expect(when("front door yesterday 3pm")).toMatchObject({ rest: "front door", ms: at(2026, 12, 3, 15) });
    expect(when("3pm garage")).toMatchObject({ rest: "garage" });
  });

  it("treats a short day name as a weak guess, since it could be part of a name", () => {
    expect(when("sun room")).toMatchObject({ rest: "room", strong: false });
    expect(when("sunday")?.strong).toBe(true);
    expect(when("sun 3pm")?.strong).toBe(true);
  });

  it("follows the zone across a daylight-saving change", () => {
    // Clocks went back on 1 November 2026 in Toronto.
    expect(when("nov 1 3am")?.ms).toBe(Date.UTC(2026, 10, 1, 8));
    expect(when("oct 31 3am")?.ms).toBe(Date.UTC(2026, 9, 31, 7));
  });
});

describe("remembering recent places", () => {
  const Q = (s = "") => new URLSearchParams(s);
  it("names cameras, views and All cameras, and nothing else", () => {
    expect(placeKey("/camera/abc", Q("t=5"), null)).toBe("c:abc");
    expect(placeKey("/view/v1", Q(), null)).toBe("v:v1");
    expect(placeKey("/", Q("all"), "v1")).toBe("all");
    expect(placeKey("/", Q(), null)).toBe("all");
    expect(placeKey("/", Q(), "v1")).toBeNull(); // about to open the landing view
    expect(placeKey("/activity", Q(), null)).toBeNull();
    expect(placeKey("/views", Q("id=v1"), null)).toBeNull();
  });

  it("keeps the newest first, without repeats, up to a limit", () => {
    expect(bump(["a", "b", "c"], "c")).toEqual(["c", "a", "b"]);
    expect(bump(["a", "b"], "d", 2)).toEqual(["d", "a"]);
    expect(bump([], "a")).toEqual(["a"]);
  });
});
