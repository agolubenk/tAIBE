import { eq, inArray } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { resetTestDatabase } from "./helpers/database";
import { addTask, createForest } from "./helpers/forest";

type Forest = Awaited<ReturnType<typeof createForest>>;
type BoardTask = { id: string; permanence: string | null };
type BoardData = {
  columns: { tasks: BoardTask[] }[];
  archivedTasks: BoardTask[];
  plannedTasks: BoardTask[];
};
type Board = { data: BoardData; pagination: { total: number } };

function byId(data: BoardData) {
  const tasks = [
    ...data.columns.flatMap((column) => column.tasks),
    ...data.archivedTasks,
    ...data.plannedTasks,
  ];
  return Object.fromEntries(tasks.map((task) => [task.id, task.permanence]));
}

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
  return { total: board.pagination.total, byId: byId(board.data) };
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

  it("gives My tasks the category of each card", async () => {
    const forest = await createForest();
    const focus = await addTask(forest.project.id, "Фокус: доступность");
    const plain = await addTask(forest.project.id, "Обычная");
    await db
      .update(schema.taskTable)
      .set({ userId: forest.ownerId })
      .where(inArray(schema.taskTable.id, [focus.id, plain.id]));
    await setCategory(forest, focus.id, "focus", { state: "dormant" });

    const res = await forest.ownerApi(
      "GET",
      `/task/assigned?workspaceId=${forest.workspace.id}`,
    );
    expect(res.status).toBe(200);
    const { tasks } = res.body as { tasks: BoardTask[] };
    expect(
      Object.fromEntries(tasks.map((task) => [task.id, task.permanence])),
    ).toEqual({ [focus.id]: "focus", [plain.id]: null });
  });

  it("keeps permanent cards off a public board, whatever the filter", async () => {
    const forest = await createForest();
    const guarded = await addTask(forest.project.id, "Сторож апстрима");
    const plain = await addTask(forest.project.id, "Обычная");
    await setCategory(forest, guarded.id, "check", {
      guard: { kind: "test", ref: "a.test.ts" },
    });
    await db
      .update(schema.projectTable)
      .set({ isPublic: true })
      .where(eq(schema.projectTable.id, forest.project.id));

    for (const query of ["", "?permanence=any", "?permanence=check"]) {
      const res = await forest.ownerApi(
        "GET",
        `/public-project/${forest.project.id}${query}`,
      );
      expect(res.status).toBe(200);
      const page = res.body as BoardData & { pagination: { total: number } };
      expect(page.pagination.total).toBe(1);
      expect(byId(page)).toEqual({ [plain.id]: null });
    }
  });

  it("gives the category in the answer for one card, board view too", async () => {
    const forest = await createForest();
    const focus = await addTask(forest.project.id, "Фокус: доступность");
    const plain = await addTask(forest.project.id, "Обычная");
    await setCategory(forest, focus.id, "focus", { state: "dormant" });

    for (const view of ["board", "detail"]) {
      const permanenceOf = async (taskId: string) => {
        const res = await forest.ownerApi(
          "GET",
          `/task/${taskId}?view=${view}`,
        );
        expect(res.status).toBe(200);
        return (res.body as BoardTask).permanence;
      };
      expect(await permanenceOf(focus.id)).toBe("focus");
      expect(await permanenceOf(plain.id)).toBeNull();
    }
  });
});
