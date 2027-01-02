import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ApiKeyRow } from "./verify-api-key";

const state = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  updates: [] as Record<string, unknown>[],
}));

vi.mock("../database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../database")>();
  // The consumed key is read through a locked transaction; the nested
  // `exists(db.select(...))` checks only build SQL and never run.
  const limited = () => {
    const rows = state.row ? [state.row] : [];
    const query = Promise.resolve(rows) as Promise<unknown[]> & {
      for: (mode: string) => Promise<unknown[]>;
    };
    query.for = async () => rows;
    return query;
  };
  const select = () => ({
    from: () => ({
      innerJoin: () => ({ where: () => ({}) }),
      where: () => ({ limit: limited }),
    }),
  });
  const update = () => ({
    set: (values: Record<string, unknown>) => ({
      where: async () => {
        state.updates.push(values);
        return { rowCount: 1 };
      },
    }),
  });
  const tx = { select, update };
  return {
    ...actual,
    default: {
      select,
      transaction: async (cb: (t: unknown) => unknown) => cb(tx),
    },
  };
});

const { checkedApiKeyFromRow, consumedApiKeyFromRow, verifyApiKey } =
  await import("./verify-api-key");

function keyRow(overrides: Partial<ApiKeyRow> = {}): ApiKeyRow {
  return {
    id: "key_1",
    configId: "default",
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
    metadata: null,
    ownerRole: "user",
    ownerName: "Owner",
    ...overrides,
  } as ApiKeyRow;
}

const allowance = {
  status: "valid" as const,
  remaining: null,
  lastRefillAt: null,
  requestCount: 1,
  rateLimit: null,
};

describe("checkedApiKeyFromRow", () => {
  it("reads workspace-scoped metadata into the matching scope", () => {
    const key = checkedApiKeyFromRow(
      keyRow({ metadata: JSON.stringify({ workspaceId: "ws-a" }) }),
    );
    expect(key.metadata).toEqual({ workspaceId: "ws-a" });
    expect(key.workspaceScope).toEqual({
      kind: "workspace",
      workspaceId: "ws-a",
    });
    expect(key.access).toBe("full");
  });

  it("keeps a key without metadata unscoped", () => {
    const key = checkedApiKeyFromRow(keyRow());
    expect(key.metadata).toBeNull();
    expect(key.workspaceScope).toEqual({ kind: "all" });
    expect(key.access).toBe("full");
  });

  it("fails closed on unreadable metadata without throwing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const key = checkedApiKeyFromRow(keyRow({ metadata: "{not json" }));
      expect(key.metadata).toBeNull();
      expect(key.workspaceScope).toEqual({ kind: "invalid" });
      expect(key.access).toBe("read");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("key_1"));
    } finally {
      warn.mockRestore();
    }
  });

  it("derives scope and access from one decode of read-only metadata", () => {
    const key = checkedApiKeyFromRow(
      keyRow({
        metadata: JSON.stringify({ workspaceId: "ws-a", access: "read" }),
      }),
    );
    expect(key.workspaceScope).toEqual({
      kind: "workspace",
      workspaceId: "ws-a",
    });
    expect(key.access).toBe("read");
  });
});

describe("consumedApiKeyFromRow", () => {
  it("carries the same metadata view as the non-consuming read", () => {
    const now = new Date();
    const row = keyRow({ metadata: JSON.stringify({ workspaceId: "ws-a" }) });
    const consumed = consumedApiKeyFromRow(row, allowance, now);
    const checked = checkedApiKeyFromRow(row);
    expect(consumed.metadata).toEqual(checked.metadata);
    expect(consumed.workspaceScope).toEqual(checked.workspaceScope);
    expect(consumed.access).toEqual(checked.access);
    expect(consumed.remaining).toBeNull();
    expect(consumed.requestCount).toBe(1);
    expect(consumed.lastRequest).toBe(now);
  });
});

describe("verifyApiKey", () => {
  beforeEach(() => {
    state.row = null;
    state.updates = [];
  });

  it("returns readable metadata with its scope and consumes the key", async () => {
    state.row = keyRow({
      metadata: JSON.stringify({ workspaceId: "ws-a" }),
    }) as unknown as Record<string, unknown>;
    const result = await verifyApiKey("tbk_secret");
    expect(result?.status).toBe("valid");
    if (result?.status === "valid") {
      expect(result.key.metadata).toEqual({ workspaceId: "ws-a" });
      expect(result.key.workspaceScope).toEqual({
        kind: "workspace",
        workspaceId: "ws-a",
      });
    }
    expect(state.updates).toHaveLength(1);
  });

  it("reads a key without metadata as unscoped", async () => {
    state.row = keyRow() as unknown as Record<string, unknown>;
    const result = await verifyApiKey("tbk_secret");
    expect(result?.status).toBe("valid");
    if (result?.status === "valid") {
      expect(result.key.metadata).toBeNull();
      expect(result.key.workspaceScope).toEqual({ kind: "all" });
    }
  });

  it("does not throw on unreadable metadata, letting the scope guard fail closed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      state.row = keyRow({ metadata: "{not json" }) as unknown as Record<
        string,
        unknown
      >;
      const result = await verifyApiKey("tbk_secret");
      expect(result?.status).toBe("valid");
      if (result?.status === "valid") {
        expect(result.key.metadata).toBeNull();
        expect(result.key.workspaceScope).toEqual({ kind: "invalid" });
        expect(result.key.access).toBe("read");
      }
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("key_1"));
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps the same metadata view when not consuming and does not update", async () => {
    state.row = keyRow({
      metadata: JSON.stringify({ workspaceId: "ws-a", access: "read" }),
    }) as unknown as Record<string, unknown>;
    const result = await verifyApiKey("tbk_secret", { consume: false });
    expect(result?.status).toBe("valid");
    if (result?.status === "valid") {
      expect(result.key.metadata).toEqual({
        workspaceId: "ws-a",
        access: "read",
      });
      expect(result.key.workspaceScope).toEqual({
        kind: "workspace",
        workspaceId: "ws-a",
      });
      expect(result.key.access).toBe("read");
    }
    expect(state.updates).toHaveLength(0);
  });
});
