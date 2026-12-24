import { describe, expect, it } from "vite-plus/test";
import {
  effectiveWipLimit,
  orderWipQueue,
  raisesPriority,
  wipStatus,
} from "./wip-limit";

describe("WIP limit (TB-268)", () => {
  it("normal mode uses the workspace limit, strict one card", () => {
    expect(effectiveWipLimit({ limit: 5, mode: "normal" })).toBe(5);
    expect(effectiveWipLimit({ limit: 5, mode: "strict" })).toBe(1);
  });

  it("refuses another card when the limit is reached and names the first in order", () => {
    const cards = [
      { id: "a", number: 9, priority: "low", blocking: false },
      { id: "b", number: 12, priority: "high", blocking: false },
      { id: "c", number: 20, priority: "low", blocking: true },
    ];
    const status = wipStatus(cards, { limit: 3, mode: "normal" });
    expect(status.count).toBe(3);
    expect(status.allowed).toBe(false);
    expect(status.queue.map((card) => card.id)).toEqual(["c", "b", "a"]);

    const room = wipStatus(cards.slice(0, 2), { limit: 3, mode: "normal" });
    expect(room.allowed).toBe(true);
  });

  it("strict mode allows no new card once one is in progress", () => {
    const cards = [{ id: "a", number: 1, priority: "medium", blocking: false }];
    expect(wipStatus(cards, { limit: 5, mode: "strict" }).allowed).toBe(false);
  });

  it("orders the queue by blocking, then priority, then the lower number", () => {
    const ordered = orderWipQueue([
      { id: "a", number: 9, priority: "medium", blocking: false },
      { id: "b", number: 3, priority: "low", blocking: false },
      { id: "c", number: 12, priority: "low", blocking: true },
      { id: "d", number: 2, priority: "low", blocking: false },
    ]);
    expect(ordered.map((card) => card.id)).toEqual(["c", "a", "d", "b"]);
  });

  it("raises only upwards", () => {
    expect(raisesPriority("low", "high")).toBe(true);
    expect(raisesPriority("medium", "urgent")).toBe(true);
    expect(raisesPriority("high", "high")).toBe(false);
    expect(raisesPriority("urgent", "high")).toBe(false);
  });
});
