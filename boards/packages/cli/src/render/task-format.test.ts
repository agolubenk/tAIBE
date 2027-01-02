import { describe, expect, it } from "vite-plus/test";
import { prioritySegments } from "./task-format.js";
import { makeUi } from "./ui.js";

const ui = makeUi({
  color: 0,
  unicode: true,
  hyperlinks: false,
  animate: false,
  columns: 80,
});

describe("prioritySegments", () => {
  it("prints the known priorities", () => {
    expect(prioritySegments(ui, "high").map((part) => part.text)).toEqual([
      "▆ ",
      "High",
    ]);
  });

  it("renders nothing for an unknown or prototype-key priority", () => {
    expect(prioritySegments(ui, "no-priority")).toEqual([]);
    expect(prioritySegments(ui, "constructor")).toEqual([]);
    expect(prioritySegments(ui, "toString")).toEqual([]);
  });
});
