import { describe, expect, it } from "vite-plus/test";
import { nextPlanDue, nextPoint } from "./schedule";

const at = (iso: string) => new Date(iso);

describe("nextPoint", () => {
  it("adds the days to the start", () => {
    expect(nextPoint({ days: 7 }, at("2026-12-01T10:00:00Z"))).toEqual(
      at("2026-12-08T10:00:00Z"),
    );
  });

  it("takes the next cron run in UTC", () => {
    // Monday 09:00 UTC; 2026-12-02 is a Wednesday.
    expect(
      nextPoint({ cron: "0 9 * * 1" }, at("2026-12-02T10:00:00Z")),
    ).toEqual(at("2026-12-07T09:00:00Z"));
  });

  it("is strictly after the start", () => {
    expect(
      nextPoint({ cron: "0 9 * * 1" }, at("2026-12-07T09:00:00Z")),
    ).toEqual(at("2026-12-14T09:00:00Z"));
  });
});

describe("nextPlanDue (count «plan»)", () => {
  it("is the next point after the last due date", () => {
    expect(
      nextPlanDue(
        { days: 7 },
        at("2026-12-01T00:00:00Z"),
        at("2026-12-01T00:10:00Z"),
      ),
    ).toEqual(at("2026-12-08T00:00:00Z"));
    expect(
      nextPlanDue(
        { cron: "0 9 * * 1" },
        at("2026-12-07T09:00:00Z"),
        at("2026-12-07T09:10:00Z"),
      ),
    ).toEqual(at("2026-12-14T09:00:00Z"));
  });

  it("skips the points that passed while the server slept, in phase", () => {
    expect(
      nextPlanDue(
        { days: 7 },
        at("2026-12-01T00:00:00Z"),
        at("2026-12-20T00:00:00Z"),
      ),
    ).toEqual(at("2026-12-22T00:00:00Z"));
    expect(
      nextPlanDue(
        { cron: "0 9 * * 1" },
        at("2026-12-07T09:00:00Z"),
        at("2026-12-23T12:00:00Z"),
      ),
    ).toEqual(at("2026-12-28T09:00:00Z"));
  });

  it("is after now when now is exactly on a point", () => {
    expect(
      nextPlanDue(
        { days: 7 },
        at("2026-12-01T00:00:00Z"),
        at("2026-12-15T00:00:00Z"),
      ),
    ).toEqual(at("2026-12-22T00:00:00Z"));
  });
});
