import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import db from "../../apps/api/src/database";
import {
  agentJournalTable,
  cardHistoryTable,
  cardMetaTable,
  ownerApprovalTable,
} from "../../apps/api/src/database/forest-schema";
import { resetTestDatabase } from "./helpers/database";
import { addTask, createForest } from "./helpers/forest";

type Forest = Awaited<ReturnType<typeof createForest>>;

const ACCEPTED = {
  reason: "Апстрим не принимает правку",
  decidedBy: "владелец",
  reviewAt: "2027-06-01",
};

const metaOf = async (taskId: string) =>
  db.query.cardMetaTable.findFirst({
    where: eq(cardMetaTable.taskId, taskId),
  });

function request(
  forest: Forest,
  taskId: string,
  permanence: string | null,
  permanenceParams: Record<string, unknown> | null,
) {
  return forest.agent("/approvals", {
    action: "set_permanence",
    targetId: taskId,
    permanence: { permanence, permanenceParams },
    reason: "правило 2: решение владельца",
  });
}

const approve = (forest: Forest, approvalId: string) =>
  forest.owner(`/approvals/${approvalId}/decide`, { decision: "approved" });

describe("API integration: set_permanence carries the owner's three changes (rule 2)", () => {
  beforeEach(resetTestDatabase);

  it("applies accepted on «да» and journals the request", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id, "Решено не делать");

    const requested = await request(forest, task.id, "accepted", ACCEPTED);
    expect(requested.status).toBe(200);
    expect(requested.body.status).toBe("pending");
    expect((await metaOf(task.id))?.permanence ?? null).toBeNull();

    const decided = await approve(forest, requested.body.id);
    expect(decided.body.status).toBe("consumed");
    expect(await metaOf(task.id)).toMatchObject({
      permanence: "accepted",
      permanenceParams: ACCEPTED,
      nextDueAt: null,
    });
    const [applied] = await db
      .select()
      .from(agentJournalTable)
      .where(
        and(
          eq(agentJournalTable.targetId, task.id),
          eq(agentJournalTable.action, "approval.applied"),
        ),
      );
    expect(applied?.detail).toContain(requested.body.id);
  });

  it("removes a category on «да»", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id, "Сторож");
    const put = await forest.ownerApi(
      "PUT",
      `/forest/${forest.workspace.id}/cards/${task.id}/meta`,
      {
        permanence: "check",
        permanenceParams: { guard: { kind: "test", ref: "a.test.ts" } },
      },
    );
    expect(put.status).toBe(200);

    const requested = await request(forest, task.id, null, null);
    expect((await approve(forest, requested.body.id)).body.status).toBe(
      "consumed",
    );
    expect(await metaOf(task.id)).toMatchObject({
      permanence: null,
      permanenceParams: null,
    });
  });

  it("refuses accepted without a review date at the request", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id, "Без даты");
    const { reviewAt: _date, ...noDate } = ACCEPTED;

    const res = await request(forest, task.id, "accepted", noDate);
    expect(res.status).toBe(400);
    expect(res.body.message).toContain("permanence_invalid");
    expect(await db.select().from(ownerApprovalTable)).toHaveLength(0);
  });

  it("fails the «да» when the card reached a final column after the request", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id, "Закрыли раньше");
    const requested = await request(forest, task.id, "accepted", ACCEPTED);
    const moved = await forest.ownerApi("PUT", `/task/status/${task.id}`, {
      status: "done",
    });
    expect(moved.status).toBe(200);

    const decided = await approve(forest, requested.body.id);
    expect(decided.body.status).toBe("failed");
    expect(decided.body.failReason).toContain("final_status");
    expect((await metaOf(task.id))?.permanence ?? null).toBeNull();
  });

  it("fails the «да» when the stored params no longer match the hash", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id, "Подмена");
    const requested = await request(forest, task.id, "accepted", ACCEPTED);
    await db
      .update(ownerApprovalTable)
      .set({
        params: {
          permanence: "accepted",
          permanenceParams: JSON.stringify({
            ...ACCEPTED,
            reviewAt: "2099-01-01",
          }),
        },
      })
      .where(eq(ownerApprovalTable.id, requested.body.id));

    const decided = await approve(forest, requested.body.id);
    expect(decided.body.status).toBe("failed");
    expect(decided.body.failReason).toBe("params_mismatch");
    expect((await metaOf(task.id))?.permanence ?? null).toBeNull();
  });

  it("refuses a request without the permanence object, with a code", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id, "Без поля");

    const res = await forest.agent("/approvals", {
      action: "set_permanence",
      targetId: task.id,
      reason: "правило 2: решение владельца",
    });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain("permanence_invalid");
    expect(await db.select().from(ownerApprovalTable)).toHaveLength(0);
  });

  it("consumes a «да» for the category the card already has, writing nothing", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id, "Уже решено");
    const put = await forest.ownerApi(
      "PUT",
      `/forest/${forest.workspace.id}/cards/${task.id}/meta`,
      { permanence: "accepted", permanenceParams: ACCEPTED },
    );
    expect(put.status).toBe(200);
    const historyOf = async () =>
      db
        .select()
        .from(cardHistoryTable)
        .where(eq(cardHistoryTable.taskId, task.id));
    const historyBefore = (await historyOf()).length;
    const metaBefore = await metaOf(task.id);

    const requested = await request(forest, task.id, "accepted", ACCEPTED);
    const decided = await approve(forest, requested.body.id);
    expect(decided.body.status).toBe("consumed");
    expect(await historyOf()).toHaveLength(historyBefore);
    expect(await metaOf(task.id)).toEqual(metaBefore);
  });
});
