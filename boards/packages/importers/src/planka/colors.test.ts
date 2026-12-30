import { describe, expect, it } from "vite-plus/test";
import { FALLBACK_COLOR, labelColorToHex } from "./colors.js";

describe("labelColorToHex", () => {
  it("maps Planka palette names to hex", () => {
    expect(labelColorToHex("berry-red")).toBe("#e83855");
    expect(labelColorToHex("muddy-grey")).toBe("#69655a");
  });

  it("falls back for missing, unknown and prototype-key colors", () => {
    expect(labelColorToHex(null)).toBe(FALLBACK_COLOR);
    expect(labelColorToHex(undefined)).toBe(FALLBACK_COLOR);
    expect(labelColorToHex("electric-blue")).toBe(FALLBACK_COLOR);
    expect(labelColorToHex("constructor")).toBe(FALLBACK_COLOR);
    expect(labelColorToHex("toString")).toBe(FALLBACK_COLOR);
  });
});
