import { describe, expect, it } from "vite-plus/test";
import { decideFinding } from "./decide-finding";

const never = false;

describe("decideFinding", () => {
  it("creates a card for a new fingerprint", () => {
    expect(decideFinding([], never)).toEqual({
      action: "create",
      regressionOf: null,
    });
  });

  it("comments on the open card", () => {
    const cards = [
      { id: "new", closed: false },
      { id: "old", closed: true },
    ];
    expect(decideFinding(cards, never)).toEqual({
      action: "comment",
      taskId: "new",
    });
  });

  it("changes nothing when the open card has this run", () => {
    const cards = [{ id: "a", closed: false }];
    expect(decideFinding(cards, true)).toEqual({
      action: "unchanged",
      taskId: "a",
    });
  });

  it("makes a regression card linked to the newest closed card", () => {
    const cards = [
      { id: "b", closed: true },
      { id: "a", closed: true },
    ];
    expect(decideFinding(cards, never)).toEqual({
      action: "create",
      regressionOf: "b",
    });
  });
});
