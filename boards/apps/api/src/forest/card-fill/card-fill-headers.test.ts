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
    // A bare percent is not an escape; the sender must encode it as %25.
    expect(parseNote("sale 50% off")).toBeNull();
    expect(parseNote("x".repeat(2000))).toBe("x".repeat(2000));
    expect(parseNote("x".repeat(2001))).toBeNull();
    expect(parseNote(undefined)).toBeNull();
    expect(parseNote("")).toBeNull();
  });

  it("applies the limit after percent-decoding", () => {
    expect(parseNote("%41".repeat(2000))).toBe("A".repeat(2000));
    expect(parseNote("%41".repeat(2001))).toBeNull();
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
      `https://example.com/${"a".repeat(481)}`,
      undefined,
      "",
    ]) {
      expect(parseLink(link), String(link)).toBeNull();
    }
  });

  it("keeps a link of exactly the 500 character limit", () => {
    const link = `https://example.com/${"a".repeat(480)}`;
    expect(link).toHaveLength(500);
    expect(parseLink(link)).toBe(link);
  });
});
