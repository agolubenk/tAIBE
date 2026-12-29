import { describe, expect, it } from "vite-plus/test";
import { countedAtIndex, movePoint, toChainPatch } from "./chain-order";
import type { ChainPoint } from "./chain-point-values";

const point = (id: string, model = id, models: string[] = []) =>
  ({
    id,
    model,
    models,
    baseUrl: "https://gw.example/v1",
    keySource: "settings",
    callsToday: 4,
  }) as ChainPoint;
const chain = [point("a"), point("b"), point("c")];
const ids = (points: ChainPoint[]) => points.map(({ id }) => id).join("");

describe("chain order", () => {
  it("swaps a point with its neighbour and leaves the list as it was", () => {
    expect(ids(movePoint(chain, 1, -1))).toBe("bac");
    expect(ids(movePoint(chain, 1, 1))).toBe("acb");
    expect(ids(chain)).toBe("abc");
  });

  it("does not move a point past either end", () => {
    expect(ids(movePoint(chain, 0, -1))).toBe("abc");
    expect(ids(movePoint(chain, 2, 1))).toBe("abc");
  });

  it("sends stored points by id, without a key field", () => {
    expect(toChainPatch([point("a", "m", ["x"])])).toEqual([
      { id: "a", baseUrl: "https://gw.example/v1", model: "m", models: ["x"] },
    ]);
  });

  it("finds the earlier point that takes the calls of a repeated model", () => {
    const points = [point("a", "m"), point("b", "n", ["k"]), point("c", "k")];
    expect(points.map((_, index) => countedAtIndex(points, index))).toEqual([
      null,
      null,
      1,
    ]);
    expect(countedAtIndex([{ model: null, models: [] }], 0)).toBeNull();
  });
});
