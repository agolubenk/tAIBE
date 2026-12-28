import { describe, expect, it } from "vite-plus/test";
import {
  BUG_BALANCE_KEY,
  bugBalanceSettingsSchema,
  keepBugBalance,
  NO_LIMITS,
  overLimits,
  parseMetadata,
  readBugBalance,
} from "./bug-balance-settings";

describe("bug balance settings (TB-171, R-073)", () => {
  it("reads metadata text, and anything but a JSON object as empty", () => {
    expect(parseMetadata('{"a":1}')).toEqual({ a: 1 });
    expect(parseMetadata(null)).toEqual({});
    expect(parseMetadata("not json")).toEqual({});
    expect(parseMetadata("[1]")).toEqual({});
    expect(parseMetadata("null")).toEqual({});
  });

  it("reads the stored limits; a broken value means no limits", () => {
    const limits = { openBugs: 20, weeklyGrowth: 5 };
    expect(readBugBalance({ [BUG_BALANCE_KEY]: limits })).toEqual(limits);
    expect(readBugBalance({})).toEqual(NO_LIMITS);
    expect(readBugBalance({ [BUG_BALANCE_KEY]: { openBugs: "20" } })).toEqual(
      NO_LIMITS,
    );
    expect(
      readBugBalance({
        [BUG_BALANCE_KEY]: { openBugs: 0, weeklyGrowth: null },
      }),
    ).toEqual(NO_LIMITS);
  });

  it("accepts whole positive limits or null, and no other keys", () => {
    const parse = (value: unknown) =>
      bugBalanceSettingsSchema.safeParse(value).success;
    expect(parse({ openBugs: 20, weeklyGrowth: null })).toBe(true);
    expect(parse({ openBugs: null, weeklyGrowth: null })).toBe(true);
    expect(parse({ openBugs: 0, weeklyGrowth: null })).toBe(false);
    expect(parse({ openBugs: 2.5, weeklyGrowth: null })).toBe(false);
    expect(parse({ openBugs: 20 })).toBe(false);
    expect(parse({ openBugs: 20, weeklyGrowth: 1, block: true })).toBe(false);
  });

  it("an organization update keeps the stored limits and drops the caller's", () => {
    const stored = {
      [BUG_BALANCE_KEY]: { openBugs: 20, weeklyGrowth: null },
      x: 1,
    };
    expect(keepBugBalance({ y: 2 }, stored)).toEqual({
      y: 2,
      [BUG_BALANCE_KEY]: { openBugs: 20, weeklyGrowth: null },
    });
    expect(
      keepBugBalance(
        { [BUG_BALANCE_KEY]: { openBugs: 1, weeklyGrowth: 1 } },
        stored,
      ),
    ).toEqual({ [BUG_BALANCE_KEY]: { openBugs: 20, weeklyGrowth: null } });
    expect(
      keepBugBalance({ [BUG_BALANCE_KEY]: { openBugs: 1 }, y: 2 }, { x: 1 }),
    ).toEqual({
      y: 2,
    });
  });

  it("is over a limit at the limit, never without one", () => {
    const limits = { openBugs: 20, weeklyGrowth: 3 };
    expect(overLimits(limits, { openBugs: 19, weeklyGrowth: 2 })).toEqual({
      openBugs: false,
      weeklyGrowth: false,
    });
    expect(overLimits(limits, { openBugs: 20, weeklyGrowth: 3 })).toEqual({
      openBugs: true,
      weeklyGrowth: true,
    });
    expect(overLimits(NO_LIMITS, { openBugs: 999, weeklyGrowth: 99 })).toEqual({
      openBugs: false,
      weeklyGrowth: false,
    });
    expect(
      overLimits(limits, { openBugs: 0, weeklyGrowth: -4 }).weeklyGrowth,
    ).toBe(false);
  });
});
