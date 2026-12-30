import { describe, expect, it } from "vite-plus/test";
import { parsePermissions } from "./parse-permissions";

describe("parsePermissions", () => {
  it("returns null for an unset permission column, meaning unscoped", () => {
    expect(parsePermissions(null)).toBeNull();
  });

  it("parses a stored permission map", () => {
    expect(
      parsePermissions(JSON.stringify({ task: ["read", "update"] })),
    ).toEqual({ task: ["read", "update"] });
  });

  it("denies everything for malformed or non-object payloads", () => {
    for (const raw of [
      "{not json",
      "null",
      "[]",
      "5",
      '"task"',
      JSON.stringify({ task: "read" }),
      JSON.stringify({ task: ["read", 1] }),
    ]) {
      expect(parsePermissions(raw)).toEqual({});
    }
  });
});
