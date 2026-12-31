import { describe, expect, it } from "vite-plus/test";
import { createSlug } from "./create-slug";

describe("createSlug", () => {
  it("lowercases and joins words with single hyphens", () => {
    expect(createSlug("  Acme Team Board ")).toBe("acme-team-board");
    expect(createSlug("a_b  -  c")).toBe("a-b-c");
  });

  it("strips special characters and edge hyphens", () => {
    expect(createSlug("Hello, World!")).toBe("hello-world");
    expect(createSlug("---")).toBe("");
    expect(createSlug("Заголовок")).toBe("");
  });
});
