import { and, eq, inArray } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import {
  cardMetaTable,
  guardRunTable,
} from "../../apps/api/src/database/forest-schema";
import { resetTestDatabase } from "./helpers/database";
import { PERMANENT_MAX } from "../../apps/api/src/forest/read/list-permanent";
import { addTask, createForest, relate } from "./helpers/forest";

type Forest = Awaited<ReturnType<typeof createForest>>;
type Card = {
  taskId: string;
  urgency: string | null;
  greenStreak: number | null;
  lastRun: { status: string } | null;
};

async function categorize(
  forest: Forest,
  title: string,
  permanence: string,
  permanenceParams: Record<string, unknown>,
) {
  const task = await addTask(forest.project.id, title);
  const put = await forest.ownerApi(
    "PUT",
    `/forest/${forest.workspace.id}/cards/${task.id}/meta`,
    { permanence, permanenceParams },
  );
  expect(put.status).toBe(200);
  return task;
}

async function runs(forest: Forest, taskId: string, statuses: string[]) {
  // Oldest first: each run is a minute after the one before.
  const start = Date.now() - statuses.length * 60_000;
  await db.insert(guardRunTable).values(
    statuses.map((status, index) => ({
      workspaceId: forest.workspace.id,
      taskId,
      status: status as "green" | "red",
      source: "ci" as const,
      runUrl: `https://github.com/o/r/actions/runs/${taskId}-${index}`,
      ranAt: new Date(start + index * 60_000),
      runCreatedAt: new Date(start + index * 60_000),
    })),
  );
}

const GUARD = { guard: { kind: "ci", ref: "ci.yml", repo: "o/r" } };

describe("API integration: GET permanent shows the lanes (rule 5)", () => {
  beforeEach(resetTestDatabase);

  it("puts each card in its lane, urgent first, with the guard runs", async () => {
    const forest = await createForest();
    const calm = await categorize(forest, "Зелёный сторож", "check", GUARD);
    const red = await categorize(forest, "Красный сторож", "check", GUARD);
    await runs(forest, calm.id, ["red", "green", "green", "green"]);
    await runs(forest, red.id, ["green", "green", "red"]);
    const periodic = await categorize(
      forest,
      "Обзор зависимостей",
      "periodic",
      {
        interval: { days: 7 },
        from: "plan",
      },
    );
    await db
      .update(cardMetaTable)
      .set({ nextDueAt: new Date(Date.now() - 3_600_000) })
      .where(eq(cardMetaTable.taskId, periodic.id));
    const accepted = await categorize(forest, "Решено не делать", "accepted", {
      reason: "Апстрим",
      decidedBy: "владелец",
      reviewAt: "2020-01-01",
    });
    const focus = await categorize(forest, "Доступность", "focus", {
      state: "dormant",
    });
    await addTask(forest.project.id, "Обычная");

    const res = await forest.owner(`/permanent`);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(5);
    const lanes = res.body.lanes as Record<string, Card[]>;
    expect(lanes.check?.map((card) => card.taskId)).toEqual([red.id, calm.id]);
    expect(lanes.check?.[0]).toMatchObject({
      urgency: "red",
      greenStreak: 0,
      lastRun: { status: "red" },
    });
    expect(lanes.check?.[1]).toMatchObject({
      urgency: null,
      greenStreak: 3,
      lastRun: { status: "green" },
    });
    expect(lanes.periodic?.[0]).toMatchObject({
      taskId: periodic.id,
      urgency: "overdue",
      greenStreak: null,
      lastRun: null,
    });
    expect(lanes.accepted?.[0]).toMatchObject({
      taskId: accepted.id,
      urgency: "review",
    });
    expect(lanes.focus?.[0]).toMatchObject({ taskId: focus.id, urgency: null });
  });
});

describe("API integration: GET permanent — last run ties and the total (TB-306)", () => {
  beforeEach(resetTestDatabase);

  it("picks the last run by attempt, run_id, ran_at and id when run_created_at ties", async () => {
    const forest = await createForest();
    const card = await categorize(forest, "Сторож", "check", GUARD);
    const at = new Date("2026-12-01T10:00:00.000Z");
    const base = {
      workspaceId: forest.workspace.id,
      taskId: card.id,
      source: "ci" as const,
      runCreatedAt: at,
      ranAt: at,
    };
    await db.insert(guardRunTable).values([
      {
        ...base,
        id: "run-a1",
        status: "red",
        runUrl: "https://example.test/1",
        attempt: 1,
        runId: 1,
      },
      {
        ...base,
        id: "run-a2",
        status: "red",
        runUrl: "https://example.test/2",
        attempt: 1,
        runId: 2,
      },
      {
        ...base,
        id: "run-b1",
        status: "red",
        runUrl: "https://example.test/3",
        attempt: 1,
        runId: 2,
        ranAt: new Date(at.getTime() + 1000),
      },
      {
        ...base,
        id: "run-b2",
        status: "green",
        runUrl: "https://example.test/4",
        attempt: 1,
        runId: 2,
        ranAt: new Date(at.getTime() + 1000),
      },
    ]);
    const list = async () => {
      const res = await forest.owner(`/permanent`);
      expect(res.status).toBe(200);
      const lanes = res.body.lanes as Record<string, Card[]>;
      return lanes.check?.find((item) => item.taskId === card.id);
    };
    expect((await list())?.lastRun?.status).toBe("green");
    expect(
      ((await list())?.lastRun as { runUrl?: string } | null)?.runUrl,
    ).toBe("https://example.test/4");

    await db.insert(guardRunTable).values({
      ...base,
      id: "run-c",
      status: "red",
      runUrl: "https://example.test/5",
      attempt: 2,
      runId: 0,
    });
    expect((await list())?.lastRun?.status).toBe("red");
    expect(
      ((await list())?.lastRun as { runUrl?: string } | null)?.runUrl,
    ).toBe("https://example.test/5");
  });

  it("counts every permanent card in total beyond the 200-card limit", async () => {
    const forest = await createForest();
    const count = PERMANENT_MAX + 1;
    const tasks = await db
      .insert(schema.taskTable)
      .values(
        Array.from({ length: count }, (_, index) => ({
          projectId: forest.project.id,
          title: `Постоянная ${index}`,
          status: "to-do",
          number: index + 1,
          position: index + 1,
        })),
      )
      .returning();
    await db.insert(cardMetaTable).values(
      tasks.map((task) => ({
        taskId: task.id,
        workspaceId: forest.workspace.id,
        permanence: "check" as const,
        permanenceParams: GUARD,
        updatedBy: forest.ownerId,
      })),
    );

    const res = await forest.owner(`/permanent`);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(count);
    const lanes = res.body.lanes as Record<string, Card[]>;
    expect(lanes.check).toHaveLength(PERMANENT_MAX);
  });
});

describe("API integration: an episode under a permanent question is felled (rule 10)", () => {
  beforeEach(resetTestDatabase);

  it("fells the final episode subtree and drops its link to the parent", async () => {
    const forest = await createForest();
    const parent = await categorize(forest, "Тема", "focus", {
      state: "focus",
    });
    const episode = await addTask(forest.project.id, "Эпизод");
    const step = await addTask(forest.project.id, "Шаг эпизода");
    await relate(parent.id, episode.id);
    await relate(episode.id, step.id);
    await db
      .update(schema.taskTable)
      .set({ status: "done" })
      .where(inArray(schema.taskTable.id, [episode.id, step.id]));

    const felled = await forest.owner("/fell", {
      kind: "tree",
      rootId: episode.id,
      reason: "эпизод закрыт",
    });
    expect(felled.status).toBe(200);
    expect(felled.body.taskCount).toBe(2);

    const links = await db
      .select()
      .from(schema.taskRelationTable)
      .where(
        and(
          eq(schema.taskRelationTable.sourceTaskId, parent.id),
          eq(schema.taskRelationTable.relationType, "subtask"),
        ),
      );
    expect(links).toHaveLength(0);
    const parentRow = await db.query.taskTable.findFirst({
      where: eq(schema.taskTable.id, parent.id),
    });
    expect(parentRow?.status).toBe("to-do");
  });

  it("still refuses a branch whose parent has no category", async () => {
    const forest = await createForest();
    const parent = await addTask(forest.project.id, "Обычный корень");
    const child = await addTask(forest.project.id, "Ветка");
    await relate(parent.id, child.id);
    await db
      .update(schema.taskTable)
      .set({ status: "done" })
      .where(inArray(schema.taskTable.id, [parent.id, child.id]));

    const branch = await forest.owner("/fell", {
      kind: "tree",
      rootId: child.id,
      reason: "done",
    });
    expect(branch.status).toBe(400);
    expect(branch.body.message).toContain("not_a_tree");
  });
});
