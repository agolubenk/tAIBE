import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { EPISODE_ACTION } from "../../apps/api/src/forest/permanence/tick/episodes";
import { FOCUS_END_ACTION } from "../../apps/api/src/forest/permanence/tick/focus-summary";
import {
  GUARD_RUN_DELETE_LIMIT,
  GUARD_RUN_KEEP_DAYS,
} from "../../apps/api/src/forest/permanence/tick/guard-run-cleanup";
import {
  permanencePass,
  runPermanenceTick,
} from "../../apps/api/src/forest/permanence/tick/permanence-tick";
import { resetTestDatabase } from "./helpers/database";
import { addTask, createForest, relate } from "./helpers/forest";
import { holdCardMetaLock } from "./helpers/hold-locks";

const publish = vi.hoisted(() =>
  vi.fn(async (_type: string, _data: unknown) => undefined),
);
vi.mock("../../apps/api/src/events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../apps/api/src/events")>()),
  publishEvent: publish,
}));

type Forest = Awaited<ReturnType<typeof createForest>>;
const DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms);

async function setCategory(
  forest: Forest,
  taskId: string,
  permanence: "check" | "periodic" | "focus" | "accepted",
  permanenceParams: Record<string, unknown>,
  nextDueAt: Date | null = null,
) {
  await db.insert(schema.cardMetaTable).values({
    taskId,
    workspaceId: forest.workspace.id,
    permanence,
    permanenceParams,
    nextDueAt,
    updatedBy: forest.ownerId,
  });
}

async function addBug(forest: Forest, title: string, createdAt = new Date()) {
  const [bug] = await db
    .insert(schema.taskTable)
    .values({
      projectId: forest.project.id,
      title,
      status: "to-do",
      number: null,
      createdAt,
    })
    .returning();
  if (!bug) throw new Error("bug insert returned nothing");
  await db.insert(schema.cardMetaTable).values({
    taskId: bug.id,
    workspaceId: forest.workspace.id,
    kind: "bug",
    updatedBy: forest.ownerId,
  });
  return bug;
}

async function close(taskId: string, completedAt = new Date()) {
  await db
    .update(schema.taskTable)
    .set({ status: "done", completedAt })
    .where(eq(schema.taskTable.id, taskId));
}

async function episodesOf(rootId: string) {
  return db
    .select({
      id: schema.taskTable.id,
      title: schema.taskTable.title,
      status: schema.taskTable.status,
      dueDate: schema.taskTable.dueDate,
    })
    .from(schema.taskRelationTable)
    .innerJoin(
      schema.taskTable,
      eq(schema.taskTable.id, schema.taskRelationTable.targetTaskId),
    )
    .innerJoin(
      schema.agentJournalTable,
      and(
        eq(schema.agentJournalTable.targetId, schema.taskTable.id),
        eq(schema.agentJournalTable.action, EPISODE_ACTION),
      ),
    )
    .where(
      and(
        eq(schema.taskRelationTable.sourceTaskId, rootId),
        eq(schema.taskRelationTable.relationType, "subtask"),
      ),
    );
}

async function metaOf(taskId: string) {
  const [meta] = await db
    .select()
    .from(schema.cardMetaTable)
    .where(eq(schema.cardMetaTable.taskId, taskId));
  return meta;
}

describe("API integration: permanence-tick (TB-45 rule 6)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    publish.mockClear();
  });

  it("opens exactly one periodic episode for two instances and two runs in a row (acceptance 7)", async () => {
    const forest = await createForest();
    const root = await addTask(forest.project.id, "Аудит доступа");
    const due = ago(60_000);
    await setCategory(
      forest,
      root.id,
      "periodic",
      { interval: { days: 7 }, from: "plan" },
      due,
    );

    // Two instances: the lease lets one through; a pass around the lease
    // meets the FOR UPDATE of the card_meta row.
    await Promise.all([
      runPermanenceTick(),
      runPermanenceTick(),
      permanencePass(new Date()),
    ]);
    await permanencePass(new Date());

    const episodes = await episodesOf(root.id);
    expect(episodes).toHaveLength(1);
    const [episode] = episodes;
    expect(episode?.status).toBe("to-do");
    expect(episode?.title).toMatch(/^Аудит доступа — \d{4}-\d{2}-\d{2}$/);
    const next = new Date(due.getTime() + 7 * DAY);
    expect((await metaOf(root.id))?.nextDueAt).toEqual(next);
    expect(episode?.dueDate).toEqual(next);
    expect(publish).toHaveBeenCalledWith(
      "task.created",
      expect.objectContaining({ taskId: episode?.id, source: "permanence" }),
    );
  });

  it("counts «close» from the close of the episode (acceptance 7)", async () => {
    const forest = await createForest();
    const root = await addTask(forest.project.id, "Обзор зависимостей");
    await setCategory(
      forest,
      root.id,
      "periodic",
      { interval: { days: 3 }, from: "close" },
      ago(60_000),
    );

    await permanencePass(new Date());
    const [episode] = await episodesOf(root.id);
    expect(episode).toBeDefined();
    expect((await metaOf(root.id))?.nextDueAt).toBeNull();

    await permanencePass(new Date());
    expect((await metaOf(root.id))?.nextDueAt).toBeNull();

    const closedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
    await close(episode?.id ?? "", closedAt);
    await permanencePass(new Date());

    expect((await metaOf(root.id))?.nextDueAt).toEqual(
      new Date(closedAt.getTime() + 3 * DAY),
    );
    expect(await episodesOf(root.id)).toHaveLength(1);
  });

  // Control #602: a stuck write on one card_meta row must not hold the pass.
  it("skips a card whose card_meta row another write holds and finishes the pass", async () => {
    const forest = await createForest();
    const held = await addTask(forest.project.id, "Занятый корень");
    const free = await addTask(forest.project.id, "Свободный корень");
    const weekly = { interval: { days: 7 }, from: "plan" };
    await setCategory(forest, held.id, "periodic", weekly, ago(60_000));
    await setCategory(forest, free.id, "periodic", weekly, ago(60_000));
    const release = await holdCardMetaLock(held.id);

    const started = Date.now();
    const outcome = await permanencePass(new Date()).finally(release);
    const took = Date.now() - started;

    expect(outcome.degraded).toBe(true);
    expect(outcome.episodes).toBe(1);
    expect(took).toBeLessThan(10_000);
    expect(await episodesOf(free.id)).toHaveLength(1);
    expect(await episodesOf(held.id)).toHaveLength(0);

    // The row is free again: the next pass opens the held card's episode.
    expect((await permanencePass(new Date())).episodes).toBe(1);
    expect(await episodesOf(held.id)).toHaveLength(1);
  });

  it("wakes a focus on N bugs in the window and writes the summary after the close (acceptance 8)", async () => {
    const forest = await createForest();
    const root = await addTask(forest.project.id, "Фокус: вход");
    await setCategory(forest, root.id, "focus", {
      state: "dormant",
      trigger: { bugs: 2, days: 7 },
    });
    const child = await addBug(forest, "Падает вход по ссылке");
    await relate(root.id, child.id, "subtask");
    const related = await addBug(forest, "Двойной редирект");
    await relate(related.id, root.id, "related");
    const old = await addBug(forest, "Старая ошибка", ago(10 * DAY));
    await relate(root.id, old.id, "related");
    const task = await addTask(forest.project.id, "Не ошибка");
    await relate(root.id, task.id, "related");
    // A relation does not check the workspace: a bug of another one does
    // not count and does not go into the summary.
    const other = await createForest();
    const foreign = await addBug(other, "Чужая ошибка");
    await relate(root.id, foreign.id, "related");

    const before = Date.now();
    await permanencePass(new Date());
    await permanencePass(new Date());
    const after = Date.now();

    const episodes = await episodesOf(root.id);
    expect(episodes).toHaveLength(1);
    // Decision 8: the episode is due in episodeDays (7 by default).
    const due = episodes[0]?.dueDate?.getTime() ?? 0;
    expect(due).toBeGreaterThanOrEqual(before + 7 * DAY);
    expect(due).toBeLessThanOrEqual(after + 7 * DAY);
    const focused = await metaOf(root.id);
    expect(focused?.permanenceParams).toMatchObject({
      state: "focus",
      goal: "разобрать 2 ошибки",
    });
    expect(focused?.updatedBy).toBe("system:permanence");
    const history = await db.execute(
      sql`SELECT actor_id FROM card_history WHERE task_id = ${root.id} AND kind = 'meta' AND actor_id = 'system:permanence'`,
    );
    expect(history.rows).toHaveLength(1);

    const episodeId = episodes[0]?.id ?? "";
    await close(child.id);
    await close(foreign.id);
    await close(episodeId);
    publish.mockClear();
    await permanencePass(new Date());
    await permanencePass(new Date());

    // Decision 7: the summary goes out as task.updated of the root, not as
    // comment.created, which integrations take for a user's comment.
    const published = publish.mock.calls.map((call) => call[0]);
    expect(published).toContain("task.updated");
    expect(published).not.toContain("comment.created");

    const comments = await db
      .select({
        content: schema.activityTable.content,
        userId: schema.activityTable.userId,
      })
      .from(schema.activityTable)
      .where(
        and(
          eq(schema.activityTable.taskId, root.id),
          eq(schema.activityTable.type, "comment"),
          eq(schema.activityTable.externalSource, "permanence"),
        ),
      );
    expect(comments).toHaveLength(1);
    expect(comments[0]?.userId).toBeNull();
    expect(comments[0]?.content).toContain(`«${episodes[0]?.title}»`);
    expect(comments[0]?.content).toContain("Закрытые ошибки: 1.");
    expect(comments[0]?.content).toContain("Падает вход по ссылке");
    expect(comments[0]?.content).not.toContain("Чужая ошибка");

    const dormant = await metaOf(root.id);
    expect(dormant?.permanenceParams).toEqual({
      state: "dormant",
      trigger: { bugs: 2, days: 7 },
    });
    // The bugs the episode took on do not open the next one.
    expect(await episodesOf(root.id)).toHaveLength(1);
    const ends = await db
      .select()
      .from(schema.agentJournalTable)
      .where(eq(schema.agentJournalTable.action, FOCUS_END_ACTION));
    expect(ends.map((entry) => entry.targetId)).toEqual([episodeId]);
  });

  it("keeps a dormant focus below the trigger asleep", async () => {
    const forest = await createForest();
    const root = await addTask(forest.project.id, "Фокус: платежи");
    await setCategory(forest, root.id, "focus", {
      state: "dormant",
      trigger: { bugs: 3, days: 7 },
    });
    const bug = await addBug(forest, "Двойное списание");
    await relate(root.id, bug.id, "related");

    await permanencePass(new Date());

    expect(await episodesOf(root.id)).toHaveLength(0);
    expect((await metaOf(root.id))?.permanenceParams).toMatchObject({
      state: "dormant",
    });
  });

  it("deletes at most 1 000 old guard runs a pass and keeps the two rows of Д4", async () => {
    const forest = await createForest();
    const card = await addTask(forest.project.id, "Сторож: вход");
    const fresh = await addTask(forest.project.id, "Сторож: свежий");
    const bug = await addBug(forest, "Красный вход");
    const old = ago((GUARD_RUN_KEEP_DAYS + 8) * DAY);
    const total = GUARD_RUN_DELETE_LIMIT + 5;
    const rows = Array.from({ length: total }, (_, i) => ({
      workspaceId: forest.workspace.id,
      taskId: card.id,
      status: (i === 500 ? "red" : "green") as "red" | "green",
      source: "ci" as const,
      runUrl: `https://ci.example/run/${i}`,
      ranAt: old,
      runCreatedAt: new Date(old.getTime() + i * 1000),
      bugTaskId: i === 500 ? bug.id : null,
    }));
    await db.insert(schema.guardRunTable).values(rows);
    await db.insert(schema.guardRunTable).values(
      [0, 1, 2].map((i) => ({
        workspaceId: forest.workspace.id,
        taskId: fresh.id,
        status: "green" as const,
        source: "ci" as const,
        runUrl: `https://ci.example/fresh/${i}`,
        ranAt: new Date(),
        runCreatedAt: new Date(),
      })),
    );

    const first = await permanencePass(new Date());
    expect(first.cleaned).toBe(GUARD_RUN_DELETE_LIMIT);
    const second = await permanencePass(new Date());
    expect(second.cleaned).toBe(total - 2 - GUARD_RUN_DELETE_LIMIT);

    const left = await db
      .select({ runUrl: schema.guardRunTable.runUrl })
      .from(schema.guardRunTable)
      .where(eq(schema.guardRunTable.taskId, card.id));
    expect(left.map((row) => row.runUrl).sort()).toEqual(
      [
        `https://ci.example/run/${total - 1}`,
        "https://ci.example/run/500",
      ].sort(),
    );
    const kept = await db
      .select({ id: schema.guardRunTable.id })
      .from(schema.guardRunTable)
      .where(eq(schema.guardRunTable.taskId, fresh.id));
    expect(kept).toHaveLength(3);
  });

  it("runs a pass over 5 000 cards and 50 permanent ones within p95 200 ms (acceptance 13)", async () => {
    const forest = await createForest();
    const ids: string[] = [];
    for (let chunk = 0; chunk < 5; chunk++) {
      const tasks = await db
        .insert(schema.taskTable)
        .values(
          Array.from({ length: 1000 }, (_, i) => ({
            projectId: forest.project.id,
            title: `Карточка ${chunk * 1000 + i}`,
            status: "to-do",
            number: null,
          })),
        )
        .returning({ id: schema.taskTable.id });
      ids.push(...tasks.map((task) => task.id));
    }
    const future = new Date(Date.now() + 3 * DAY);
    const params = (i: number) =>
      i < 20
        ? ([
            "check",
            { guard: { kind: "test", ref: `tests/t${i}.test.ts` } },
          ] as const)
        : i < 30
          ? ([
              "accepted",
              {
                reason: "известно",
                decidedBy: "владелец",
                reviewAt: "2027-06-01",
              },
            ] as const)
          : i < 40
            ? (["periodic", { interval: { days: 7 }, from: "plan" }] as const)
            : ([
                "focus",
                { state: "dormant", trigger: { bugs: 3, days: 7 } },
              ] as const);
    await db.insert(schema.cardMetaTable).values(
      ids.slice(0, 50).map((taskId, i) => {
        const [permanence, permanenceParams] = params(i);
        return {
          taskId,
          workspaceId: forest.workspace.id,
          permanence,
          permanenceParams,
          nextDueAt: permanence === "periodic" ? future : null,
          updatedBy: forest.ownerId,
        };
      }),
    );

    await permanencePass(new Date());
    const times: number[] = [];
    for (let run = 0; run < 20; run++) {
      const start = performance.now();
      const outcome = await permanencePass(new Date());
      times.push(performance.now() - start);
      expect(outcome.episodes).toBe(0);
      expect(outcome.degraded).toBeUndefined();
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.ceil(times.length * 0.95) - 1] ?? Infinity;
    expect(p95).toBeLessThanOrEqual(200);
  });
});
