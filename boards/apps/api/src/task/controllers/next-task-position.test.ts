import { describe, expect, it } from "vite-plus/test";
import { assertTaskPosition, MAX_TASK_POSITION } from "./next-task-position";

describe("assertTaskPosition", () => {
  it("accepts the inclusive boundaries", () => {
    expect(() => assertTaskPosition(0)).not.toThrow();
    expect(() => assertTaskPosition(MAX_TASK_POSITION)).not.toThrow();
  });

  it("rejects out-of-range, fractional, and non-number positions", () => {
    for (const position of [
      -1,
      MAX_TASK_POSITION + 1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      undefined as unknown as number,
      null as unknown as number,
      "5" as unknown as number,
    ]) {
      expect(() => assertTaskPosition(position)).toThrow(/Position must be/);
    }
  });
});
