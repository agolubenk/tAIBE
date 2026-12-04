import { describe, expect, it } from "vite-plus/test";
import type { ActorPortion } from "./actor-rollback-types";
import { addPortion, EMPTY_TOTALS, portionStep } from "./rollback-totals";

// TB-43 S43-2 leaf 2 (R-023 rule 5). Written with the contract; the leaf
// changes only rollback-totals.ts.
function portion(over: Partial<ActorPortion> = {}): ActorPortion {
  return {
    counts: { reverted: 0, already: 0, conflict: 0, fixed: 0, failed: 0 },
    remaining: 0,
    approvalsRejected: 0,
    cards: [],
    cardRefs: [],
    ...over,
  };
}

const card = (
  taskId: string,
  over: Partial<ActorPortion["cards"][number]> = {},
) => ({ taskId, ok: true, error: null, reverted: 1, conflicts: [], ...over });

describe("addPortion", () => {
  it("sums the counts, the rejected approvals and the portions", () => {
    const first = addPortion(
      EMPTY_TOTALS,
      portion({
        counts: { reverted: 200, already: 3, conflict: 2, fixed: 1, failed: 0 },
        approvalsRejected: 2,
      }),
    );
    const second = addPortion(
      first,
      portion({
        counts: { reverted: 50, already: 0, conflict: 1, fixed: 0, failed: 4 },
        approvalsRejected: 1,
      }),
    );
    expect(second).toMatchObject({
      reverted: 250,
      already: 3,
      conflict: 3,
      fixed: 1,
      failed: 4,
      approvalsRejected: 3,
      portions: 2,
    });
  });

  it("keeps failed cards in first-failure order and updates their error", () => {
    const first = addPortion(
      EMPTY_TOTALS,
      portion({
        cards: [
          card("a", { ok: false, error: "locked", reverted: 0 }),
          card("b"),
          card("c", { ok: false, error: "gone", reverted: 0 }),
        ],
      }),
    );
    expect(first.failedCards).toEqual([
      { taskId: "a", error: "locked" },
      { taskId: "c", error: "gone" },
    ]);
    const second = addPortion(
      first,
      portion({
        cards: [
          card("d", { ok: false, error: null, reverted: 0 }),
          card("a", { ok: false, error: "still locked", reverted: 0 }),
        ],
      }),
    );
    expect(second.failedCards).toEqual([
      { taskId: "a", error: "still locked" },
      { taskId: "c", error: "gone" },
      { taskId: "d", error: null },
    ]);
  });

  it("drops a failed card that a later portion put back", () => {
    const first = addPortion(
      EMPTY_TOTALS,
      portion({ cards: [card("a", { ok: false, error: "x", reverted: 0 })] }),
    );
    expect(
      addPortion(first, portion({ cards: [card("a")] })).failedCards,
    ).toEqual([]);
  });

  it("lists each conflict once with its card", () => {
    const conflicted = card("a", {
      conflicts: [
        { historyId: "h1", reason: "title changed by someone else" },
        { historyId: "h2", reason: "status changed by someone else" },
      ],
    });
    const first = addPortion(EMPTY_TOTALS, portion({ cards: [conflicted] }));
    const second = addPortion(
      first,
      portion({
        cards: [
          conflicted,
          card("b", { conflicts: [{ historyId: "h3", reason: "moved" }] }),
        ],
      }),
    );
    expect(second.conflicts).toEqual([
      { taskId: "a", historyId: "h1", reason: "title changed by someone else" },
      {
        taskId: "a",
        historyId: "h2",
        reason: "status changed by someone else",
      },
      { taskId: "b", historyId: "h3", reason: "moved" },
    ]);
  });

  it("changes neither input", () => {
    const totals = addPortion(
      EMPTY_TOTALS,
      portion({ cards: [card("a", { ok: false, error: "x", reverted: 0 })] }),
    );
    const before = structuredClone(totals);
    const next = portion({
      counts: { reverted: 1, already: 0, conflict: 0, fixed: 0, failed: 0 },
      cards: [
        card("a"),
        card("b", { conflicts: [{ historyId: "h", reason: "r" }] }),
      ],
    });
    const nextBefore = structuredClone(next);
    addPortion(totals, next);
    expect(totals).toEqual(before);
    expect(next).toEqual(nextBefore);
    expect(EMPTY_TOTALS).toMatchObject({
      portions: 0,
      failedCards: [],
      conflicts: [],
    });
  });
});

describe("portionStep", () => {
  const counts = { reverted: 0, already: 0, conflict: 0, fixed: 0, failed: 0 };

  it("is done when nothing remains", () => {
    expect(portionStep(portion({ remaining: 0 }))).toEqual({ kind: "done" });
  });

  it("goes on with remaining as the next expectEdits", () => {
    expect(
      portionStep(
        portion({ remaining: 50, counts: { ...counts, reverted: 200 } }),
      ),
    ).toEqual({ kind: "next", expectEdits: 50 });
  });

  it("stops when a portion put nothing back", () => {
    expect(
      portionStep(portion({ remaining: 7, counts: { ...counts, failed: 3 } })),
    ).toEqual({ kind: "stuck" });
  });
});
