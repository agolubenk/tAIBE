import { describe, expect, it } from "vite-plus/test";
import { fitKnownIssues, KNOWN_ISSUES_BYTES } from "./known-issues";

const row = (n: number, reason = "Медленно на старых данных") => ({
  slug: "TB",
  number: n,
  title: `Принятая проблема ${n}`,
  params: {
    reason,
    decidedBy: "владелец",
    reviewAt: "2027-01-15",
  },
});

const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length;

describe("fitKnownIssues (TB-45 rule 9)", () => {
  it("keeps the rows in order with the do-not-fix mark", () => {
    const { items, cut } = fitKnownIssues([
      { ...row(1), params: { ...row(1).params, boundary: "только архив" } },
      row(2),
    ]);
    expect(cut).toBe(false);
    expect(items).toEqual([
      {
        key: "TB-1",
        title: "Принятая проблема 1",
        reason: "Медленно на старых данных",
        boundary: "только архив",
        reviewAt: "2027-01-15",
        doNotFix: true,
      },
      expect.objectContaining({ key: "TB-2", boundary: null }),
    ]);
  });

  it("holds at most 10 and says the 11th was cut", () => {
    const rows = Array.from({ length: 11 }, (_, i) => row(i + 1));
    const { items, cut } = fitKnownIssues(rows);
    expect(items).toHaveLength(10);
    expect(cut).toBe(true);
  });

  it("stays within 4 KB with long Cyrillic texts and cuts them with «…»", () => {
    // The longest texts the accepted schema stores: 2000 and 500 characters.
    const long = "длинная причина ".repeat(125).slice(0, 2000);
    const boundary = "граница ".repeat(63).slice(0, 500);
    const rows = Array.from({ length: 11 }, (_, i) => ({
      ...row(i + 1, long),
      title: "т".repeat(500),
      params: { ...row(i + 1, long).params, boundary },
    }));
    const { items, cut } = fitKnownIssues(rows);
    expect(cut).toBe(true);
    expect(items.length).toBeGreaterThan(0);
    expect(items.length).toBeLessThan(10);
    const added =
      bytes({ knownIssues: items }) - 2 + 1 + ',"knownIssues"'.length;
    expect(added).toBeLessThanOrEqual(KNOWN_ISSUES_BYTES);
    const [first] = items;
    expect(Array.from(first?.reason ?? "")).toHaveLength(240);
    expect(first?.reason.endsWith("…")).toBe(true);
    expect(Array.from(first?.title ?? "")).toHaveLength(100);
    expect(Array.from(first?.boundary ?? "")).toHaveLength(120);
  });

  it("leaves out a row whose params are not accepted params", () => {
    const { items, cut } = fitKnownIssues([
      { ...row(1), params: { reason: "нет даты пересмотра" } },
      row(2),
    ]);
    expect(items.map((item) => item.key)).toEqual(["TB-2"]);
    expect(cut).toBe(false);
  });

  it("does not split a surrogate pair when it cuts", () => {
    const { items } = fitKnownIssues([row(1, "😀".repeat(300))]);
    const reason = items[0]?.reason ?? "";
    expect(Array.from(reason)).toHaveLength(240);
    expect(reason.slice(0, -1)).toBe("😀".repeat(239));
  });
});
