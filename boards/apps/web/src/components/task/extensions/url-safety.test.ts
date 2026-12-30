import { describe, expect, it } from "vite-plus/test";
import {
  escapeHtml,
  escapeMarkdownText,
  escapeMarkdownTitle,
  formatMarkdownUrl,
  isValidUrl,
} from "./url-safety";

describe("isValidUrl", () => {
  it("accepts http and https addresses", () => {
    expect(isValidUrl("http://example.com")).toBe(true);
    expect(isValidUrl("https://example.com/a?b=1")).toBe(true);
  });

  it("rejects other protocols, relative paths and malformed input", () => {
    expect(isValidUrl("javascript:alert(1)")).toBe(false);
    expect(isValidUrl("data:text/html,hi")).toBe(false);
    expect(isValidUrl("/dashboard")).toBe(false);
    expect(isValidUrl("not a url")).toBe(false);
  });
});

describe("escapeHtml", () => {
  it("escapes the characters that can close an attribute", () => {
    expect(escapeHtml(`<a href="x&y">`)).toBe(
      "&lt;a href=&quot;x&amp;y&quot;&gt;",
    );
  });
});

describe("escapeMarkdownText", () => {
  it("escapes brackets and backslashes in alt text", () => {
    expect(escapeMarkdownText("![report].png")).toBe("!\\[report\\].png");
    expect(escapeMarkdownText("a\\b")).toBe("a\\\\b");
  });
});

describe("escapeMarkdownTitle", () => {
  it("escapes quotes and backslashes in a link title", () => {
    expect(escapeMarkdownTitle('say "hi"')).toBe('say \\"hi\\"');
    expect(escapeMarkdownTitle("a\\b")).toBe("a\\\\b");
  });
});

describe("formatMarkdownUrl", () => {
  it("leaves a plain destination untouched", () => {
    expect(formatMarkdownUrl("https://example.com/a")).toBe(
      "https://example.com/a",
    );
  });

  it("wraps destinations containing whitespace in angle brackets", () => {
    expect(formatMarkdownUrl("https://example.com/a b")).toBe(
      "<https://example.com/a b>",
    );
  });

  it("encodes angle brackets inside a wrapped destination", () => {
    expect(formatMarkdownUrl("https://example.com/<x>")).toBe(
      "<https://example.com/%3Cx%3E>",
    );
  });
});
