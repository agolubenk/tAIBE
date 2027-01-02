import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import db from "../../apps/api/src/database";
import {
  agentJournalTable,
  cardMetaTable,
} from "../../apps/api/src/database/forest-schema";
import { taskTable } from "../../apps/api/src/database/schema";
import { updateTaskStatus } from "../../apps/api/src/plugins/github/services/task-service";
import bulkUpdateTasks from "../../apps/api/src/task/controllers/bulk-update-tasks";
import { resetTestDatabase } from "./helpers/database";
import { addTask, createForest } from "./helpers/forest";

type Forest = Awaited<ReturnType<typeof createForest>>;

async function permanentCard(forest: Forest) {
  const task = await addTask(forest.project.id, "Апстрим kaneo");
  const put = await forest.ownerApi(
    "PUT",
    `/forest/${forest.workspace.id}/cards/${task.id}/meta`,
    {
      permanence: "check",
      permanenceParams: { guard: { kind: "test", ref: "a.test.ts" } },
    },
  );
  expect(put.status).toBe(200);
  return task;
}

const statusOf = async (taskId: string) =>
  (await db.query.taskTable.findFirst({ where: eq(taskTable.id, taskId) }))
    ?.status;

describe("API integration: a permanent question keeps its status (rule 1)", () => {
  beforeEach(resetTestDatabase);

  it("answers 409 permanent to the status route and keeps the card", async () => {
    const forest = await createForest();
    const task = await permanentCard(forest);

    const res = await forest.ownerApi("PUT", `/task/status/${task.id}`, {
      status: "done",
    });

    expect(res.status).toBe(409);
    expect(res.body.message).toContain("permanent");
    expect(await statusOf(task.id)).toBe("to-do");
  });

  it("refuses a bulk status change that includes a permanent card", async () => {
    const forest = await createForest();
    const task = await permanentCard(forest);
    const other = await addTask(forest.project.id, "Обычная");

    await expect(
      bulkUpdateTasks({
        taskIds: [task.id, other.id],
        operation: "updateStatus",
        value: "in-progress",
        userId: forest.ownerId,
      }),
    ).rejects.toThrow("permanent");
    expect(await statusOf(task.id)).toBe("to-do");
    expect(await statusOf(other.id)).toBe("to-do");
  });

  it("keeps the status from a webhook and logs the refusal", async () => {
    const forest = await createForest();
    const task = await permanentCard(forest);

    expect(await updateTaskStatus(task.id, "done")).toEqual({
      applied: false,
      refused: "permanent-question",
    });
    expect(await statusOf(task.id)).toBe("to-do");

    const [entry] = await db
      .select()
      .from(agentJournalTable)
      .where(
        and(
          eq(agentJournalTable.targetId, task.id),
          eq(agentJournalTable.action, "permanence.status_refused"),
        ),
      );
    expect(entry).toMatchObject({
      workspaceId: forest.workspace.id,
      actorKind: "system",
      outcome: "denied",
      detail: "integration-webhook: to-do -> done (permanent-question)",
    });
  });

  it("lets the card move again once the owner removes the category", async () => {
    const forest = await createForest();
    const task = await permanentCard(forest);
    await db
      .update(cardMetaTable)
      .set({ permanence: null, permanenceParams: null })
      .where(eq(cardMetaTable.taskId, task.id));

    const res = await forest.ownerApi("PUT", `/task/status/${task.id}`, {
      status: "in-progress",
    });

    expect(res.status).toBe(200);
    expect(await statusOf(task.id)).toBe("in-progress");
  });
});
