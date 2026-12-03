import { beforeEach, describe, expect, it } from "vite-plus/test";
import { resetTestDatabase } from "./helpers/database";
import { addTask, createForest } from "./helpers/forest";

type Forest = Awaited<ReturnType<typeof createForest>>;
type BoardTask = { id: string; permanence: string | null };
type Board = {
  data: {
    columns: { tasks: BoardTask[] }[];
    archivedTasks: BoardTask[];
    plannedTasks: BoardTask[];
  };
  pagination: { total: number };
};

async function setCategory(
  forest: Forest,
  taskId: string,
  permanence: string,
  permanenceParams: Record<string, unknown>,
) {
  const res = await forest.ownerApi(
    "PUT",
    `/forest/${forest.workspace.id}/cards/${taskId}/meta`,
    { permanence, permanenceParams },
  );
  expect(res.status).toBe(200);
}

async function list(forest: Forest, query = "") {
  const res = await forest.ownerApi(
    "GET",
    `/task/tasks/${forest.project.id}${query}`,
  );
  expect(res.status).toBe(200);
  const board = res.body as Board;
  const tasks = [
    ...board.data.columns.flatMap((column) => column.tasks),
    ...board.data.archivedTasks,
    ...board.data.plannedTasks,
  ];
  return {
    total: board.pagination.total,
    byId: Object.fromEntries(tasks.map((task) => [task.id, task.permanence])),
  };
}

describe("API integration: the task list filters permanent questions (rule 4)", () => {
  beforeEach(resetTestDatabase);

  it("returns the category of each card and filters by it", async () => {
    const forest = await createForest();
    const guarded = await addTask(forest.project.id, "Сторож апстрима");
    const focus = await addTask(forest.project.id, "Фокус: доступность");
    const plain = await addTask(forest.project.id, "Обычная");
    await setCategory(forest, guarded.id, "check", {
      guard: { kind: "test", ref: "a.test.ts" },
    });
    await setCategory(forest, focus.id, "focus", { state: "dormant" });

    expect((await list(forest)).byId).toEqual({
      [guarded.id]: "check",
      [focus.id]: "focus",
      [plain.id]: null,
    });
    expect(await list(forest, "?permanence=none")).toEqual({
      total: 1,
      byId: { [plain.id]: null },
    });
    expect(await list(forest, "?permanence=any")).toEqual({
      total: 2,
      byId: { [guarded.id]: "check", [focus.id]: "focus" },
    });
    expect(await list(forest, "?permanence=focus")).toEqual({
      total: 1,
      byId: { [focus.id]: "focus" },
    });
  });

  it("keeps a card with fields but no category in none", async () => {
    const forest = await createForest();
    const task = await addTask(forest.project.id, "С полями");
    const put = await forest.ownerApi(
      "PUT",
      `/forest/${forest.workspace.id}/cards/${task.id}/meta`,
      { contextPack: "заметка" },
    );
    expect(put.status).toBe(200);

    expect((await list(forest, "?permanence=none")).byId).toEqual({
      [task.id]: null,
    });
    expect((await list(forest, "?permanence=any")).total).toBe(0);
  });

  it("refuses an unknown filter value", async () => {
    const forest = await createForest();
    const res = await forest.ownerApi(
      "GET",
      `/task/tasks/${forest.project.id}?permanence=forever`,
    );
    expect(res.status).toBe(400);
  });
});
