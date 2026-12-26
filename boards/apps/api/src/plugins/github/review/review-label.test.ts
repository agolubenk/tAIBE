import { describe, expect, it } from "vite-plus/test";
import { hasReviewLabel, isFromFork } from "./review-label";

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

  it("fails closed without a base repository", () => {
    const head = { repo: { id: 2 } };
    expect(isFromFork({ head })).toBe(true);
    expect(isFromFork({ head, base: {} })).toBe(true);
    expect(isFromFork({ head, base: { repo: null } })).toBe(true);
  });
});

describe("hasReviewLabel (TB-172)", () => {
  it("ignores case, as GitHub does, and other labels", () => {
    expect(
      hasReviewLabel([{ name: "bug" }, { name: "Review-Requested" }]),
    ).toBe(true);
    expect(hasReviewLabel([{ name: "bug" }, undefined])).toBe(false);
    expect(hasReviewLabel(undefined)).toBe(false);
  });
});
