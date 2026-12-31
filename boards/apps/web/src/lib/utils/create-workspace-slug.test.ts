import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  createUniqueWorkspaceSlug,
  createWorkspaceBaseSlug,
  isReservedWorkspaceSlug,
  isWorkspaceSlugCollisionError,
} from "./create-workspace-slug";

const routeTree = readFileSync(
  resolve(import.meta.dirname, "../../routeTree.gen.ts"),
  "utf8",
);

describe("isReservedWorkspaceSlug", () => {
  it("reserves every top-level route segment of the app", () => {
    const segments = new Set(
      [...routeTree.matchAll(/fullPath: '\/([^/$']+)/g)].map((match) =>
        match[1].toLowerCase(),
      ),
    );

    expect(segments.has("account")).toBe(true);
    for (const segment of segments)
      expect(isReservedWorkspaceSlug(segment), segment).toBe(true);
  });

  it("matches case-insensitively", () => {
    expect(isReservedWorkspaceSlug("Account")).toBe(true);
    expect(isReservedWorkspaceSlug("acme")).toBe(false);
  });
});

describe("createWorkspaceBaseSlug", () => {
  it("slugifies the name and falls back for empty results", () => {
    expect(createWorkspaceBaseSlug("Acme Team")).toBe("acme-team");
    expect(createWorkspaceBaseSlug("!!!")).toBe("workspace");
  });
});

describe("createUniqueWorkspaceSlug", () => {
  it("keeps a free base slug as is", () => {
    expect(createUniqueWorkspaceSlug("Acme", ["other"])).toBe("acme");
  });

  it("adds a suffix when the slug is taken or reserved", () => {
    const taken = createUniqueWorkspaceSlug("Acme", ["ACME"]);
    expect(taken).toMatch(/^acme-[0-9a-f]{12}$/);

    const reserved = createUniqueWorkspaceSlug("Account", []);
    expect(reserved).toMatch(/^account-[0-9a-f]{12}$/);
  });
});

describe("isWorkspaceSlugCollisionError", () => {
  it("detects slug conflicts only on real errors", () => {
    expect(isWorkspaceSlugCollisionError(new Error("Workspace exists"))).toBe(
      true,
    );
    expect(isWorkspaceSlugCollisionError(new Error("slug already taken"))).toBe(
      true,
    );
    expect(isWorkspaceSlugCollisionError(new Error("Network down"))).toBe(
      false,
    );
    expect(isWorkspaceSlugCollisionError("slug")).toBe(false);
  });
});
