import { describe, expect, it } from "vite-plus/test";
import { fireDueAt, reasonOfRank } from "./fire-reason";

describe("fire reasons (TB-45 rule 8)", () => {
  it("names the reason by rank", () => {
    expect([0, 1, 2, 3, 4].map(reasonOfRank)).toEqual([
      "bug",
      "urgent",
      "episode_overdue",
      "review_due",
      "bug",
    ]);
  });

  it("dates an overdue episode by its due date and a review by its day", () => {
    const due = new Date("2026-12-01T09:30:00.000Z");
    expect(fireDueAt("episode_overdue", due, null)).toBe(due);
    expect(fireDueAt("review_due", null, "2026-12-02")?.toISOString()).toBe(
      "2026-12-02T00:00:00.000Z",
    );
    expect(fireDueAt("bug", due, "2026-12-02")).toBeNull();
    expect(fireDueAt("urgent", due, null)).toBeNull();
    expect(fireDueAt("review_due", null, null)).toBeNull();
  });

  it("gives no date for a review date edited past the schema", () => {
    expect(fireDueAt("review_due", null, "не дата")).toBeNull();
  });
});
