import { describe, expect, it } from "vite-plus/test";
import {
  assertGuardRunsRoute,
  GUARD_REPOS_MAX,
  keyAccessAllowsMethod,
  parseApiKeyAccess,
} from "./api-key-access";

describe("parseApiKeyAccess (TB-96)", () => {
  it("keeps full access for keys without the field", () => {
    for (const metadata of [
      undefined,
      null,
      "null",
      {},
      { workspaceId: "ws-a" },
      JSON.stringify({ workspaceId: "ws-a" }),
      { access: "full" },
    ]) {
      expect(parseApiKeyAccess(metadata), JSON.stringify(metadata)).toBe(
        "full",
      );
    }
  });

  it("reads only for access read, also double-encoded", () => {
    for (const metadata of [
      { access: "read" },
      { access: "read", workspaceId: "ws-a" },
      JSON.stringify({ access: "read" }),
      JSON.stringify(JSON.stringify({ access: "read" })),
    ]) {
      expect(parseApiKeyAccess(metadata), JSON.stringify(metadata)).toBe(
        "read",
      );
    }
  });

  it("fails closed on unknown values and unreadable metadata", () => {
    for (const metadata of [
      { access: "write" },
      { access: "READ" },
      { access: null },
      { access: true },
      "{not json",
      "[]",
      42,
    ]) {
      expect(parseApiKeyAccess(metadata), JSON.stringify(metadata)).toBe(
        "read",
      );
    }
  });
});

describe("keyAccessAllowsMethod (TB-96)", () => {
  it("lets a read-only key use only GET and HEAD", () => {
    for (const method of ["GET", "HEAD", "get", "head"]) {
      expect(keyAccessAllowsMethod("read", method), method).toBe(true);
    }
    for (const method of [
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "OPTIONS",
      "post",
    ]) {
      expect(keyAccessAllowsMethod("read", method), method).toBe(false);
    }
  });

  it("does not limit full keys and sessions", () => {
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      expect(keyAccessAllowsMethod("full", method), method).toBe(true);
      expect(keyAccessAllowsMethod(undefined, method), method).toBe(true);
    }
  });
});

describe("guard-runs keys (TB-45 rule 7, A2)", () => {
  it("parses the repo list: owner/name, no case, no duplicates", () => {
    expect(
      parseApiKeyAccess({
        access: "guard-runs",
        workspaceId: "ws-a",
        guardRepos: ["Acme/App", "acme/app", "acme/tools", "not a repo", 7],
      }),
    ).toEqual({ kind: "guard-runs", repos: ["acme/app", "acme/tools"] });
    expect(parseApiKeyAccess(JSON.stringify({ access: "guard-runs" }))).toEqual(
      { kind: "guard-runs", repos: [] },
    );
    const many = Array.from({ length: 30 }, (_, i) => `acme/r${i}`);
    const parsed = parseApiKeyAccess({
      access: "guard-runs",
      guardRepos: many,
    });
    expect(parsed).toMatchObject({ kind: "guard-runs" });
    expect((parsed as { repos: string[] }).repos).toHaveLength(GUARD_REPOS_MAX);
  });

  it("passes no method on its own, auth routes too", () => {
    const access = { kind: "guard-runs" as const, repos: ["acme/app"] };
    for (const method of ["GET", "HEAD", "POST", "DELETE"]) {
      expect(keyAccessAllowsMethod(access, method), method).toBe(false);
    }
  });

  it("lets through only POST of the workspace guard-runs route", () => {
    expect(assertGuardRunsRoute("POST", "/api/forest/ws-a/guard-runs")).toBe(
      "ws-a",
    );
    for (const [method, path] of [
      ["GET", "/api/forest/ws-a/guard-runs"],
      ["POST", "/api/forest/ws-a/cards/t1/guard-runs"],
      ["POST", "/api/forest/ws-a/guard-runs/x"],
      ["POST", "/api/task/t1"],
      ["POST", "/api/auth/api-key/create"],
    ] as const) {
      expect(() => assertGuardRunsRoute(method, path), path).toThrow(
        "only records guard runs",
      );
    }
  });
});
