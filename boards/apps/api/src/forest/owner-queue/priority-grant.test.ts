import { describe, expect, it } from "vite-plus/test";
import { checkPriorityGrant } from "./priority-grant";
import { rollbackRequested } from "./priority-rollback";
import type { QueueDoc, QueueEvent } from "./queue-client";

describe("priority grant from a priorities item (TB-314)", () => {
  it("allows raising a card", () => {
    expect(checkPriorityGrant({ current: "low", next: "high" }).ok).toBe(true);
  });

  it("refuses lowering the priority", () => {
    expect(checkPriorityGrant({ current: "high", next: "medium" }).ok).toBe(
      false,
    );
  });

  it("refuses raising a related card above the named one", () => {
    expect(
      checkPriorityGrant({
        current: "low",
        next: "urgent",
        relatedPriority: "high",
      }).ok,
    ).toBe(false);
    expect(
      checkPriorityGrant({
        current: "low",
        next: "high",
        relatedPriority: "high",
      }).ok,
    ).toBe(true);
  });

  it("rolls back only when the owner's console wrote «вернуть»", () => {
    const check: QueueDoc = {
      id: "d-taibe-priorities-1",
      data: { note: "вернуть" },
      version: 2,
      updatedAt: 1,
    };
    const ownerEvent: QueueEvent[] = [
      {
        at: 2,
        actor: "console:owner@example.com",
        action: "update",
        after: { note: "вернуть" },
      },
    ];
    const agentEvent: QueueEvent[] = [
      {
        at: 2,
        actor: "token:agent",
        action: "update",
        after: { note: "вернуть" },
      },
    ];
    expect(rollbackRequested(check, ownerEvent)).toBe(true);
    expect(rollbackRequested(check, agentEvent)).toBe(false);
    expect(
      rollbackRequested({ ...check, data: { note: "ok" } }, ownerEvent),
    ).toBe(false);
  });
});
