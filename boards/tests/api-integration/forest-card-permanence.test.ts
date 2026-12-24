import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import db from "../../apps/api/src/database";
import {
  agentJournalTable,
  cardHistoryTable,
  cardMetaTable,
} from "../../apps/api/src/database/forest-schema";
import { taskTable } from "../../apps/api/src/database/schema";
import { resetTestDatabase } from "./helpers/database";
import { addTask, createForest } from "./helpers/forest";

type Forest = Awaited<ReturnType<typeof createForest>>;

const metaPath = (forest: Forest, taskId: string) =>
  `/forest/${forest.workspace.id}/cards/${taskId}/meta`;

const ownerPut = (forest: Forest, taskId: string, body: unknown) =>
  forest.ownerApi("PUT", metaPath(forest, taskId), body);

async function agentPut(forest: Forest, taskId: string, body: unknown) {
  const lease = await forest.agent("/leases", { taskId }, "dev-1");
  expect(lease.status).toBe(200);
  return forest.agentApi(
    "PUT",
    metaPath(forest, taskId),
    body,
    { "x-t-boards-fence": String(lease.body.fencingToken) },
    "dev-1",
  );
}

const metaHistory = (taskId: string) =>
  db
    .select()
    .from(cardHistoryTable)
    .where(
      and(
        eq(cardHistoryTable.taskId, taskId),
        eq(cardHistoryTable.kind, "meta"),
      ),
    );

const periodic = {
  permanence: "periodic",
  permanenceParams: { interval: { days: 60 }, from: "plan" },
};
const check = {
  permanence: "check",
  permanenceParams: { guard: { kind: "test", ref: "a.test.ts" } },
};

describe("API integration: permanent questions (TB-45 S45-1)", () => {
  beforeEach(resetTestDatabase);

  it("writes the category to the history, not the scheduler's date", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id);

    const put = await ownerPut(forest, task.id, periodic);
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ ...periodic, nextDueAt: null });

    const [entry, ...rest] = await metaHistory(task.id);
    expect(rest).toEqual([]);
    expect(entry?.changes).toEqual({
      permanence: { from: null, to: "periodic" },
      permanenceParams: { from: null, to: periodic.permanenceParams },
    });

    await db
      .update(cardMetaTable)
      .set({ nextDueAt: new Date("2027-01-01T06:00:00Z") })
      .where(eq(cardMetaTable.taskId, task.id));
    expect(await metaHistory(task.id)).toHaveLength(1);
  });

  it("logs no category keys on a first write of other fields", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id);

    expect((await ownerPut(forest, task.id, { branch: "fix/x" })).status).toBe(
      200,
    );

    const [entry] = await metaHistory(task.id);
    expect(entry?.changes).toEqual({ branch: { from: null, to: "fix/x" } });
  });

  it("lets an agent set check; the owner's changes need set_permanence", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id);

    expect((await agentPut(forest, task.id, check)).status).toBe(200);

    const accepted = await agentPut(forest, task.id, {
      permanence: "accepted",
      permanenceParams: {
        reason: "только dev",
        decidedBy: "owner",
        reviewAt: "2027-03-01",
      },
    });
    expect(accepted.status).toBe(403);
    expect(accepted.body.message).toContain("approval_required");
    expect(accepted.body.reason).toBe("approval_required");

    const removed = await agentPut(forest, task.id, { permanence: null });
    expect(removed.status).toBe(403);
    expect((await agentPut(forest, task.id, periodic)).status).toBe(403);

    const denied = await db
      .select()
      .from(agentJournalTable)
      .where(
        and(
          eq(agentJournalTable.targetId, task.id),
          eq(agentJournalTable.outcome, "denied"),
        ),
      );
    expect(denied).toHaveLength(3);

    const removedByOwner = await ownerPut(forest, task.id, {
      permanence: null,
    });
    expect(removedByOwner.status).toBe(200);
    expect(removedByOwner.body).toMatchObject({
      permanence: null,
      permanenceParams: null,
    });
  });

  it("refuses accepted without a review date and params without a category", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id);

    const noDate = await ownerPut(forest, task.id, {
      permanence: "accepted",
      permanenceParams: { reason: "только dev", decidedBy: "owner" },
    });
    expect(noDate.status).toBe(400);
    expect(noDate.body.message).toContain("reviewAt");
    expect(noDate.body.reason).toBe("permanence_invalid");

    const noCategory = await ownerPut(forest, task.id, {
      permanenceParams: { state: "dormant" },
    });
    expect(noCategory.status).toBe(400);
    expect(noCategory.body.message).toContain("permanence_invalid");
    expect(noCategory.body.reason).toBe("permanence_invalid");
  });

  it("gives no category to a card in a final column", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id);
    await db
      .update(taskTable)
      .set({ status: "done" })
      .where(eq(taskTable.id, task.id));

    const put = await ownerPut(forest, task.id, check);
    expect(put.status).toBe(409);
    expect(put.body.message).toContain("final_status");
    expect(put.body.reason).toBe("final_status");
  });
});
