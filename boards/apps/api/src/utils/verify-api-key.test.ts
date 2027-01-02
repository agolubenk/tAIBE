import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
}));

vi.mock("../database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../database")>();
  const row = () => (state.row ? [state.row] : []);
  // The consumed key is read through a locked transaction; the nested
  // `exists(db.select(...))` checks only build SQL and never run.
  const select = () => ({
    from: () => ({
      innerJoin: () => ({ where: () => ({}) }),
      where: () => ({
        limit: () => ({ for: async () => row() }),
      }),
    }),
  });
  const tx = {
    select,
    update: () => ({ set: () => ({ where: async () => ({ rowCount: 1 }) }) }),
  };
  return {
    ...actual,
    default: {
      select,
      transaction: async (cb: (t: unknown) => unknown) => cb(tx),
    },
  };
});

const { verifyApiKey } = await import("./verify-api-key");

function keyRow(metadata: string | null) {
  return {
    id: "key_1",
    key: "hashed",
    name: "ci",
    start: "tbk_",
    prefix: "tbk_",
    userId: "user_1",
    referenceId: "user_1",
    enabled: true,
    expiresAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    lastRequest: null,
    lastRefillAt: null,
    remaining: null,
    refillInterval: null,
    refillAmount: null,
    rateLimitEnabled: false,
    rateLimitMax: null,
    rateLimitTimeWindow: null,
    requestCount: 0,
    permissions: "[]",
    metadata,
    ownerRole: "user",
    ownerName: "Owner",
  };
}

describe("verifyApiKey", () => {
  beforeEach(() => {
    state.row = null;
  });

  it("returns readable metadata as an object", async () => {
    state.row = keyRow(JSON.stringify({ workspaceId: "ws-a" }));
    const result = await verifyApiKey("tbk_secret");
    expect(result?.status).toBe("valid");
    if (result?.status === "valid") {
      expect(result.key.metadata).toEqual({ workspaceId: "ws-a" });
    }
  });

  it("does not throw on unreadable metadata, letting the scope guard fail closed", async () => {
    state.row = keyRow("{not json");
    const result = await verifyApiKey("tbk_secret");
    expect(result?.status).toBe("valid");
    if (result?.status === "valid") {
      expect(result.key.metadata).toBeNull();
      expect(result.key.workspaceScope).toEqual({ kind: "invalid" });
    }
  });
});
