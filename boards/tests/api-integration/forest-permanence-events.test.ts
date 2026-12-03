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

  it("publishes nothing for a write that leaves the category alone", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id, "Только заметка");

    expect(
      (await putMeta(forest, task.id, { contextPack: "заметка" })).status,
    ).toBe(200);
    expect(updatedEventsOf(task.id)).toHaveLength(0);
  });
});
