import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { eq } from "drizzle-orm";
import db, { schema } from "../../apps/api/src/database";
import * as forestSchema from "../../apps/api/src/database/forest-schema";
import { grantPriorityFromQueueItem } from "../../apps/api/src/forest/owner-queue/priority-grant";
import { rollbackForItem } from "../../apps/api/src/forest/owner-queue/priority-rollback";
import type {
  QueueClient,
  QueueDoc,
  QueueEvent,
} from "../../apps/api/src/forest/owner-queue/queue-client";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

vi.mock("../../apps/api/src/events", () => ({
  publishEvent: vi.fn(async () => undefined),
}));

beforeEach(async () => {
  await resetTestDatabase();
  vi.clearAllMocks();
});

const actor = (userId: string) => ({
  kind: "agent" as const,
  id: `agent:${userId}`,
  name: "agent",
  userId,
});

function fakeClient(note: string, writer: string): QueueClient {
  const check: QueueDoc = {
    id: "taibe-priorities-1",
    data: { note },
    version: 2,
    updatedAt: 1,
  };
  const events: QueueEvent[] = [
    { at: 2, actor: writer, action: "update", after: { note } },
  ];
  return {
    get: async (collection) => (collection === "checks" ? check : null),
    history: async () => events,
  } as unknown as QueueClient;
}

describe("priority grant from an owner priorities item (TB-314)", () => {
  it("raises a named card and a related card without a separate «да», and «вернуть» rolls it back", async () => {
    const { user, workspace } = await createWorkspaceMember({ role: "owner" });
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    const [named, related] = await db
      .insert(schema.taskTable)
      .values([
        {
          projectId: project.id,
          title: "Named",
          status: "to-do",
          priority: "medium",
          number: 1,
        },
        {
          projectId: project.id,
          title: "Related",
          status: "to-do",
          priority: "low",
          number: 2,
        },
      ])
      .returning();
    if (!named || !related) throw new Error("no tasks");
    await db.insert(schema.taskRelationTable).values({
      sourceTaskId: named.id,
      targetTaskId: related.id,
      relationType: "related",
    });

    const granted = await grantPriorityFromQueueItem({
      workspaceId: workspace.id,
      userId: user.id,
      targetId: related.id,
      value: "medium",
      actor: actor(user.id),
      queueItemId: "taibe-priorities-1",
      queueItemVersion: 1,
      relatedTo: named.id,
    });
    expect(granted.status).toBe("consumed");
    expect(granted.decidedVia).toBe("queue_priorities");
    const [afterGrant] = await db
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, related.id));
    expect(afterGrant?.priority).toBe("medium");

    // A lowering request is refused.
    await expect(
      grantPriorityFromQueueItem({
        workspaceId: workspace.id,
        userId: user.id,
        targetId: named.id,
        value: "low",
        actor: actor(user.id),
        queueItemId: "taibe-priorities-1",
        queueItemVersion: 1,
      }),
    ).rejects.toThrow(/only a raise/);

    // «вернуть» by the owner's console restores the previous priority.
    const rolled = await rollbackForItem(
      "taibe-priorities-1",
      [granted],
      fakeClient("вернуть", "console:owner@example.com"),
    );
    expect(rolled).toBe(1);
    const [afterRollback] = await db
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, related.id));
    expect(afterRollback?.priority).toBe("low");

    const journal = await db.select().from(forestSchema.agentJournalTable);
    const actions = journal.map((row) => row.action);
    expect(actions).toContain("approval.applied_by_queue_item");
    expect(actions).toContain("approval.rolled_back_by_queue_item");

    // The same answer never rolls back twice.
    expect(
      await rollbackForItem(
        "taibe-priorities-1",
        [granted],
        fakeClient("вернуть", "console:owner@example.com"),
      ),
    ).toBe(0);

    // An agent-written «вернуть» changes nothing.
    const [second] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Second",
        status: "to-do",
        priority: "low",
        number: 3,
      })
      .returning();
    if (!second) throw new Error("no task");
    const secondGrant = await grantPriorityFromQueueItem({
      workspaceId: workspace.id,
      userId: user.id,
      targetId: second.id,
      value: "medium",
      actor: actor(user.id),
      queueItemId: "taibe-priorities-2",
      queueItemVersion: 1,
    });
    expect(
      await rollbackForItem(
        "taibe-priorities-2",
        [secondGrant],
        fakeClient("вернуть", "token:agent"),
      ),
    ).toBe(0);
  });
});
