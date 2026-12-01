import { describe, expect, it } from "vite-plus/test";
import {
  linkToken,
  newLinkSecret,
  parseLinkToken,
  secretMatches,
  sha256Hex,
} from "./link-token";

// TB-31 R-4/R-6: the token in a security email link.

describe("link token", () => {
  it("parses its own token back and matches only its own secret", () => {
    const { secret, hash } = newLinkSecret();
    expect(secret).toHaveLength(43);
    expect(hash).toBe(sha256Hex(secret));
    const parts = parseLinkToken(linkToken("row_1-A", secret));
    expect(parts).toEqual({ rowId: "row_1-A", secret });
    expect(secretMatches(secret, hash)).toBe(true);
    expect(secretMatches(newLinkSecret().secret, hash)).toBe(false);
  });

  it("refuses any other shape", () => {
    const { secret } = newLinkSecret();
    for (const token of [
      "",
      secret,
      `.${secret}`,
      `row.${secret.slice(1)}`,
      `row.${secret}x`,
      `row.${secret}.x`,
      `ro w.${secret}`,
      `${"r".repeat(65)}.${secret}`,
      `row.${secret.slice(1)}=`,
    ]) {
      expect(parseLinkToken(token), token).toBeNull();
    }
  });

  it("a broken stored hash never matches", () => {
    const { secret, hash } = newLinkSecret();
    expect(secretMatches(secret, "")).toBe(false);
    expect(secretMatches(secret, hash.slice(2))).toBe(false);
    expect(secretMatches(secret, "zz")).toBe(false);
  });
});
