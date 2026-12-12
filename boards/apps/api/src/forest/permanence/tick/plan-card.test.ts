import { describe, expect, it } from "vite-plus/test";
import { type Episode, episodeCategory } from "./episodes";
import { focusSummary } from "./focus-summary";
import { SUMMARY_BUG_LIMIT } from "./linked-bugs";
import {
  type CardState,
  decidePeriodic,
  focusGoal,
  focusWindowStart,
  planCard,
} from "./plan-card";

const at = (iso: string) => new Date(iso);
const NOW = at("2026-12-03T12:00:00Z");
const weekly = { interval: { days: 7 }, from: "plan" as const };
const afterClose = { interval: { days: 7 }, from: "close" as const };

const episode = (
  completedAt: string | null,
  category: Episode["category"] = "focus",
): Episode => ({
  id: "ep1",
  title: "Аудит доступа — 2026-11-20",
  createdAt: at("2026-11-20T00:00:00Z"),
  completedAt: completedAt ? at(completedAt) : null,
  category,
});

describe("decidePeriodic (rule 6)", () => {
  it("does nothing while an episode is open", () => {
    expect(
      decidePeriodic(weekly, at("2026-12-01T00:00:00Z"), episode(null), NOW),
    ).toEqual({ kind: "none" });
  });

  it("does nothing before the due date", () => {
    expect(
      decidePeriodic(weekly, at("2026-12-04T00:00:00Z"), undefined, NOW),
    ).toEqual({ kind: "none" });
  });

  it("opens an episode on the due date and counts the next from it (plan)", () => {
    expect(
      decidePeriodic(weekly, at("2026-12-03T11:50:00Z"), undefined, NOW),
    ).toEqual({
      kind: "periodic_episode",
      nextDueAt: at("2026-12-10T11:50:00Z"),
      episodeDue: at("2026-12-10T11:50:00Z"),
    });
  });

  it("empties the due date at an episode of «close»", () => {
    expect(
      decidePeriodic(
        afterClose,
        at("2026-12-03T11:50:00Z"),
        episode("2026-11-25T00:00:00Z"),
        NOW,
      ),
    ).toEqual({
      kind: "periodic_episode",
      nextDueAt: null,
      episodeDue: at("2026-12-10T12:00:00Z"),
    });
  });

  it("sets completedAt + interval after the close (close)", () => {
    expect(
      decidePeriodic(afterClose, null, episode("2026-12-01T08:00:00Z"), NOW),
    ).toEqual({ kind: "set_due", nextDueAt: at("2026-12-08T08:00:00Z") });
  });

  it("counts the first due date from now without an episode", () => {
    expect(decidePeriodic(afterClose, null, undefined, NOW)).toEqual({
      kind: "set_due",
      nextDueAt: at("2026-12-10T12:00:00Z"),
    });
    expect(
      decidePeriodic(weekly, null, episode("2026-12-01T08:00:00Z"), NOW),
    ).toEqual({ kind: "set_due", nextDueAt: at("2026-12-10T12:00:00Z") });
  });
});

describe("focus helpers", () => {
  it("starts the window no earlier than the close of the last episode", () => {
    expect(focusWindowStart({ days: 7 }, undefined, NOW)).toEqual(
      at("2026-11-26T12:00:00Z"),
    );
    expect(
      focusWindowStart({ days: 7 }, episode("2026-12-01T00:00:00Z"), NOW),
    ).toEqual(at("2026-12-01T00:00:00Z"));
    expect(
      focusWindowStart({ days: 7 }, episode("2026-11-01T00:00:00Z"), NOW),
    ).toEqual(at("2026-11-26T12:00:00Z"));
  });

  it("names the goal with the Russian plural", () => {
    expect(focusGoal(1)).toBe("разобрать 1 ошибку");
    expect(focusGoal(3)).toBe("разобрать 3 ошибки");
    expect(focusGoal(5)).toBe("разобрать 5 ошибок");
    expect(focusGoal(12)).toBe("разобрать 12 ошибок");
    expect(focusGoal(21)).toBe("разобрать 21 ошибку");
  });

  it("writes the summary: the episode, its close date, the closed bugs", () => {
    const closed = episode("2026-12-02T15:00:00Z");
    expect(focusSummary(closed, [])).toBe(
      "Итог фокус-эпизода «Аудит доступа — 2026-11-20»: закрыт 2026-12-02.\nЗакрытых ошибок нет.",
    );
    expect(
      focusSummary(closed, [
        { id: "b1", number: 12, title: "Падает вход", completedAt: NOW },
        { id: "b2", number: null, title: "Без номера", completedAt: NOW },
      ]),
    ).toBe(
      "Итог фокус-эпизода «Аудит доступа — 2026-11-20»: закрыт 2026-12-02.\nЗакрытые ошибки: 2.\n- #12 Падает вход\n- Без номера",
    );
    const many = Array.from({ length: SUMMARY_BUG_LIMIT + 1 }, (_, i) => ({
      id: `b${i}`,
      number: i,
      title: "x".repeat(200),
      completedAt: NOW,
    }));
    const lines = focusSummary(closed, many).split("\n");
    expect(lines[1]).toBe(`Закрытые ошибки (первые ${SUMMARY_BUG_LIMIT}):`);
    expect(lines).toHaveLength(SUMMARY_BUG_LIMIT + 3);
    expect(lines.at(-1)).toBe("- и другие");
    expect(lines[2]?.length).toBeLessThanOrEqual(130);
  });

  it("cuts a long title by code points, not inside an emoji", () => {
    const closed = episode("2026-12-02T15:00:00Z");
    const title = `${"x".repeat(118)}🔥🔥🔥`;
    const [, , line] = focusSummary(closed, [
      { id: "b1", number: null, title, completedAt: NOW },
    ]).split("\n");
    expect(line).toBe(`- ${"x".repeat(118)}🔥…`);
    // With the u flag a lone surrogate is a code point of this range.
    expect(/[\uD800-\uDFFF]/u.test(line ?? "")).toBe(false);
  });
});

describe("planCard", () => {
  const card = {
    taskId: "t1",
    workspaceId: "w1",
    nextDueAt: null,
  };
  // No query runs on these paths; a reader that is touched fails the test.
  const reader = new Proxy(
    {},
    {
      get() {
        throw new Error("no query expected");
      },
    },
  ) as Parameters<typeof planCard>[0];

  it("leaves check, accepted and params outside the schema alone", async () => {
    expect(
      await planCard(
        reader,
        { ...card, permanence: "check", permanenceParams: {} },
        undefined,
        NOW,
      ),
    ).toEqual({ kind: "none" });
    expect(
      await planCard(
        reader,
        {
          ...card,
          permanence: "accepted",
          permanenceParams: {
            reason: "известно",
            decidedBy: "owner",
            reviewAt: "2026-12-01",
          },
        },
        undefined,
        NOW,
      ),
    ).toEqual({ kind: "none" });
    expect(
      await planCard(
        reader,
        {
          ...card,
          permanence: "periodic",
          permanenceParams: { interval: { days: 0 }, from: "plan" },
        },
        undefined,
        NOW,
      ),
    ).toEqual({ kind: "none" });
  });

  it("does not count bugs for a dormant topic with an open episode", async () => {
    expect(
      await planCard(
        reader,
        {
          ...card,
          permanence: "focus",
          permanenceParams: {
            state: "dormant",
            trigger: { bugs: 3, days: 7 },
          },
        },
        episode(null),
        NOW,
      ),
    ).toEqual({ kind: "none" });
  });

  it("leaves a focus topic without a closed episode alone (the owner's word)", async () => {
    expect(
      await planCard(
        reader,
        {
          ...card,
          permanence: "focus",
          permanenceParams: { state: "focus", goal: "разобрать хвосты" },
        },
        undefined,
        NOW,
      ),
    ).toEqual({ kind: "none" });
  });

  it("does not end a focus on a closed episode of the old periodic category", async () => {
    // The root was periodic; the owner moved it to focus. The last episode is
    // the closed periodic one: no summary, the params stay (Control #602).
    const focusCard: CardState = {
      ...card,
      permanence: "focus",
      permanenceParams: { state: "focus", goal: "разобрать хвосты" },
    };
    expect(
      await planCard(
        reader,
        focusCard,
        episode("2026-12-01T00:00:00Z", "periodic"),
        NOW,
      ),
    ).toEqual({ kind: "none" });
    expect(
      await planCard(
        reader,
        focusCard,
        episode("2026-12-01T00:00:00Z", null),
        NOW,
      ),
    ).toEqual({ kind: "none" });
  });
});

describe("episodeCategory", () => {
  it("reads the category that createEpisode writes to the journal", () => {
    expect(episodeCategory("focus episode of t1")).toBe("focus");
    expect(episodeCategory("periodic episode of t1")).toBe("periodic");
    expect(episodeCategory("focused episode of t1")).toBeNull();
    expect(episodeCategory(null)).toBeNull();
  });
});
