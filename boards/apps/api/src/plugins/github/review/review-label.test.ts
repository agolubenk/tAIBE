import { describe, expect, it } from "vite-plus/test";
import { isFromFork } from "./review-label";

describe("isFromFork (TB-172)", () => {
  it("is false only when head and base are one repository", () => {
    expect(
      isFromFork({ head: { repo: { id: 2 } }, base: { repo: { id: 2 } } }),
    ).toBe(false);
    expect(
      isFromFork({ head: { repo: { id: 3 } }, base: { repo: { id: 2 } } }),
    ).toBe(true);
  });

  it("treats a deleted head repository as a fork", () => {
    expect(
      isFromFork({ head: { repo: null }, base: { repo: { id: 2 } } }),
    ).toBe(true);
    expect(isFromFork({ head: {}, base: { repo: { id: 2 } } })).toBe(true);
  });
});
