import { describe, expect, it } from "vite-plus/test";
import { ownerPrioritiesItem } from "./priorities-authorization";
import type { QueueDoc, QueueEvent } from "./queue-client";

const item = (data: Record<string, unknown>, version = 3): QueueDoc => ({
  id: "d-taibe-priorities-1",
  data,
  version,
  updatedAt: 1,
});

const events = (actor: string): QueueEvent[] => [
  { at: 2, actor: "token:t-boards", action: "update", after: {} },
  { at: 1, actor, action: "set", after: {} },
];

describe("owner priorities item authorization (TB-314)", () => {
  it("accepts an owner console item with intent priorities", () => {
    const check = ownerPrioritiesItem(
      item({ intent: "priorities" }),
      events("console:owner@example.com"),
      "taibe",
    );
    expect(check).toEqual({ ok: true, version: 3 });
  });

  it("refuses an item written by an agent token", () => {
    const check = ownerPrioritiesItem(
      item({ intent: "priorities" }),
      events("token:agent"),
      "taibe",
    );
    expect(check.ok).toBe(false);
  });

  it("refuses items without the priorities intent", () => {
    const check = ownerPrioritiesItem(
      item({ intent: "other" }),
      events("console:owner@example.com"),
      "taibe",
    );
    expect(check.ok).toBe(false);
  });

  it("refuses an archived item or a workspace without a product", () => {
    expect(
      ownerPrioritiesItem(
        item({ intent: "priorities", archived: true }),
        events("console:owner@example.com"),
        "taibe",
      ).ok,
    ).toBe(false);
    expect(
      ownerPrioritiesItem(
        item({ intent: "priorities" }),
        events("console:owner@example.com"),
        null,
      ).ok,
    ).toBe(false);
  });
});
