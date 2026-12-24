import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { resetTestDatabase } from "./helpers/database";
import { addTask, createForest } from "./helpers/forest";

const publish = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../apps/api/src/events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../apps/api/src/events")>()),
  publishEvent: publish,
}));

type Forest = Awaited<ReturnType<typeof createForest>>;

const putMeta = (forest: Forest, taskId: string, body: unknown) =>
  forest.ownerApi(
    "PUT",
    `/forest/${forest.workspace.id}/cards/${taskId}/meta`,
    body,
  );

const updatedEventsOf = (taskId: string) =>
  publish.mock.calls.filter(
    ([type, data]) =>
      type === "task.updated" &&
      (data as { taskId?: string } | undefined)?.taskId === taskId,
  );

describe("API integration: a category write tells open boards (rule 4, #597 N1)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    publish.mockClear();
  });

  it("publishes task.updated when the category is set and when it is removed", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id, "Фокус: доступность");

    expect(
      (
        await putMeta(forest, task.id, {
          permanence: "focus",
          permanenceParams: { state: "dormant" },
        })
      ).status,
    ).toBe(200);
    expect(updatedEventsOf(task.id)).toEqual([
      [
        "task.updated",
        expect.objectContaining({
          taskId: task.id,
          projectId: forest.project.id,
          status: "to-do",
        }),
      ],
    ]);

    publish.mockClear();
    expect(
      (
        await putMeta(forest, task.id, {
          permanence: null,
          permanenceParams: null,
        })
      ).status,
    ).toBe(200);
    expect(updatedEventsOf(task.id)).toHaveLength(1);
  });

  it("publishes task.updated on the owner's «да» for set_permanence, set and remove", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id, "Решено не делать");
    const request = (permanence: string | null, permanenceParams: unknown) =>
      forest.agent("/approvals", {
        action: "set_permanence",
        targetId: task.id,
        permanence: { permanence, permanenceParams },
        reason: "правило 2: решение владельца",
      });
    const decide = (approvalId: string) =>
      forest.owner(`/approvals/${approvalId}/decide`, {
        decision: "approved",
      });

    const requested = await request("accepted", {
      reason: "Апстрим не принимает правку",
      decidedBy: "владелец",
      reviewAt: "2027-06-01",
    });
    expect(requested.status).toBe(200);
    const applied = await decide(requested.body.id);
    expect(applied.body.status).toBe("consumed");
    expect(updatedEventsOf(task.id)).toHaveLength(1);

    publish.mockClear();
    const removed = await request(null, null);
    const appliedRemoval = await decide(removed.body.id);
    expect(appliedRemoval.body.status).toBe("consumed");
    expect(updatedEventsOf(task.id)).toHaveLength(1);
  });

  it("publishes nothing for a write that leaves the category alone", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id, "Только заметка");

    expect(
      (await putMeta(forest, task.id, { contextPack: "заметка" })).status,
    ).toBe(200);
    expect(updatedEventsOf(task.id)).toHaveLength(0);
  });
});
