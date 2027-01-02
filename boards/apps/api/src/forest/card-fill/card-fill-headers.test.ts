import { describe, expect, it } from "vite-plus/test";
import { parseLink, parseNote } from "./card-fill-headers";

describe("parseNote", () => {
  it("decodes a percent-encoded note and trims it", () => {
    expect(parseNote("done%3A%20tests%20pass")).toBe("done: tests pass");
    expect(parseNote("%20%20")).toBeNull();
  });

  it("drops control characters but keeps tabs and line breaks", () => {
    expect(parseNote("a%00b%07c%7Fd")).toBe("abcd");
    expect(parseNote("line1%0Aline2%09tab")).toBe("line1\nline2\ttab");
  });

  it("rejects malformed escapes and overlong notes", () => {
    expect(parseNote("%E0%A4%A")).toBeNull();
    expect(parseNote("x".repeat(2000))).toBe("x".repeat(2000));
    expect(parseNote("x".repeat(2001))).toBeNull();
    expect(parseNote(undefined)).toBeNull();
    expect(parseNote("")).toBeNull();
  });
});

describe("parseLink", () => {
  it("keeps an http or https link", () => {
    expect(parseLink("https://github.com/o/r/pull/1")).toBe(
      "https://github.com/o/r/pull/1",
    );
    expect(parseLink("http://example.com/review")).toBe(
      "http://example.com/review",
    );
  });

  it("rejects other schemes, relative values and overlong links", () => {
    for (const link of [
      "javascript:alert(1)",
      "data:text/html,<b>x</b>",
      "ftp://example.com/file",
      "/o/r/pull/1",
      "not a url",
      `https://example.com/${"a".repeat(500)}`,
      undefined,
      "",
    ]) {
      expect(parseLink(link), String(link)).toBeNull();
    }
  });
});
