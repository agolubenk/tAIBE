import { describe, expect, it } from "vite-plus/test";
import {
  ACTOR_PERIODS,
  DEFAULT_ACTOR_PERIOD,
  periodSince,
} from "./actor-period";

// TB-43 S43-2 leaf 1 (R-023 rule 2). Written with the contract; the leaf
// changes only actor-period.ts.
const NOW = new Date("2026-12-03T17:30:15.250Z");

describe("periodSince", () => {
  it("counts back an hour, a day and a week in exact milliseconds", () => {
    expect(periodSince("hour", NOW)).toBe("2026-12-03T16:30:15.250Z");
    expect(periodSince("day", NOW)).toBe("2026-12-02T17:30:15.250Z");
    expect(periodSince("week", NOW)).toBe("2026-11-26T17:30:15.250Z");
  });

  it("starts 'all' at the epoch", () => {
    expect(periodSince("all", NOW)).toBe("1970-01-01T00:00:00.000Z");
  });

  it("does not use calendar days across a month or a year", () => {
    const newYear = new Date("2027-01-01T00:10:00.000Z");
    expect(periodSince("day", newYear)).toBe("2026-12-31T00:10:00.000Z");
    expect(periodSince("week", new Date("2026-03-03T12:00:00.000Z"))).toBe(
      "2026-02-24T12:00:00.000Z",
    );
  });

  it("does not change now", () => {
    const now = new Date(NOW.getTime());
    for (const period of ACTOR_PERIODS) periodSince(period, now);
    expect(now.getTime()).toBe(NOW.getTime());
  });

  it("defaults to 24 hours", () => {
    expect(DEFAULT_ACTOR_PERIOD).toBe("day");
    expect(ACTOR_PERIODS).toEqual(["hour", "day", "week", "all"]);
  });
});
