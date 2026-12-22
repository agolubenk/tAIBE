import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { loadKnownIssues } from "../../apps/api/src/forest/context/load-known-issues";
import { EPISODE_ACTION } from "../../apps/api/src/forest/permanence/episode-action";
import { resetTestDatabase } from "./helpers/database";
import { createProjectFixture } from "./helpers/fixtures";
import { addTask, createForest, relate } from "./helpers/forest";
import { addRestrictedMember, asMember } from "./helpers/forest-members";

// The real reader; one test makes it fail once.
vi.mock(
  "../../apps/api/src/forest/context/load-known-issues",
  async (original) => {
    const real =
      await original<
        typeof import("../../apps/api/src/forest/context/load-known-issues")
      >();
    return { ...real, loadKnownIssues: vi.fn(real.loadKnownIssues) };
  },
);

// TB-45 rules 8–9, acceptance 10, 11, 14. Synthetic cards only.
// Fake secret assembled at runtime, so this file holds no key-shaped literal.
const join = (...parts: string[]) => parts.join("");
const SECRET = join("gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
const MARK = "[REDACTED:api_key]";
const DAY = 86_400_000;
const isoDay = (offset: number) =>
  new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);

type Forest = Awaited<ReturnType<typeof createForest>>;

async function card(forest: Forest, title: string, number?: number) {
  const task = await addTask(forest.project.id, title);
  if (!task) throw new Error("task not created");
  if (number === undefined) return task;
  const [numbered] = await db
    .update(schema.taskTable)
    .set({ number })
    .where(eq(schema.taskTable.id, task.id))
    .returning();
  if (!numbered) throw new Error("task not numbered");
  return numbered;
}

async function setPermanence(
  forest: Forest,
  taskId: string,
  permanence: "periodic" | "accepted",
  params: Record<string, unknown>,
) {
  await db.insert(schema.cardMetaTable).values({
    taskId,
    workspaceId: forest.workspace.id,
    permanence,
    permanenceParams: params,
    updatedBy: "test",
  });
}

const accepted = (reason: string, reviewAt: string) => ({
  reason,
  decidedBy: "владелец",
  reviewAt,
});

// A subtask of the root with a due date; with the journal entry the scheduler
// writes, it is an episode, without it a subtask a person added.
async function subtask(
  forest: Forest,
  rootId: string,
  title: string,
  dueDate: Date,
  { journal = true, status = "to-do" } = {},
) {
  const task = await card(forest, title);
  await relate(rootId, task.id);
  await db
    .update(schema.taskTable)
    .set({ dueDate, status })
    .where(eq(schema.taskTable.id, task.id));
  if (journal) {
    await db.insert(schema.agentJournalTable).values({
      workspaceId: forest.workspace.id,
      actorKind: "system",
      actorId: "system:permanence",
      actorName: "permanence",
      action: EPISODE_ACTION,
      targetType: "task",
      targetId: task.id,
      outcome: "ok",
    });
  }
  return task;
}

async function sector(workspaceId: string, name: string, taskIds: string[]) {
  const [row] = await db
    .insert(schema.sectorTable)
    .values({
      workspaceId,
      name,
      detectedBy: "links-v1",
      signature: name,
      status: "active",
    })
    .returning();
  if (!row) throw new Error("sector not created");
  await db
    .insert(schema.sectorTreeTable)
    .values(taskIds.map((taskId) => ({ sectorId: row.id, taskId })));
}

type Fire = {
  taskId: string;
  reason: string;
  hot: boolean;
  dueAt: string | null;
  root: { taskId: string; title: string; projectId: string } | null;
};

describe("API integration: permanent questions in Pulse (TB-45 rule 8)", () => {
  beforeEach(resetTestDatabase);

  it("lists overdue episodes and due reviews with their reason and root", async () => {
    const forest = await createForest();
    const root = await card(forest, "Еженедельный разбор");
    await setPermanence(forest, root.id, "periodic", {
      interval: { days: 7 },
      from: "plan",
    });
    const overdueAt = new Date(Date.now() - 2 * DAY);
    const overdue = await subtask(
      forest,
      root.id,
      "Разбор — просрочен",
      overdueAt,
    );
    await subtask(
      forest,
      root.id,
      "Разбор — в срок",
      new Date(Date.now() + 2 * DAY),
    );
    await subtask(forest, root.id, "Разбор — закрыт", overdueAt, {
      status: "done",
    });
    await subtask(forest, root.id, "Подзадача человека", overdueAt, {
      journal: false,
    });

    const late = await card(forest, "Принято: медленный экспорт");
    await setPermanence(
      forest,
      late.id,
      "accepted",
      accepted("редко", isoDay(-1)),
    );
    const today = await card(forest, "Принято: старый браузер");
    await setPermanence(
      forest,
      today.id,
      "accepted",
      accepted("мало", isoDay(0)),
    );
    const later = await card(forest, "Принято: позже");
    await setPermanence(
      forest,
      later.id,
      "accepted",
      accepted("ждёт", isoDay(3)),
    );

    const urgent = await card(forest, "Срочно");
    await db
      .update(schema.taskTable)
      .set({ priority: "urgent" })
      .where(eq(schema.taskTable.id, urgent.id));
    const bug = await card(forest, "Обычная ошибка");
    await db.insert(schema.cardMetaTable).values({
      taskId: bug.id,
      workspaceId: forest.workspace.id,
      kind: "bug",
      severity: "minor",
      updatedBy: "test",
    });

    const fires = await forest.owner("/fires");
    expect(fires.status).toBe(200);
    expect(fires.body.total).toBe(5);
    const items = fires.body.items as Fire[];
    expect(items.map((item) => [item.taskId, item.reason])).toEqual([
      [urgent.id, "urgent"],
      [overdue.id, "episode_overdue"],
      [late.id, "review_due"],
      [today.id, "review_due"],
      [bug.id, "bug"],
    ]);
    const [first, episode, review] = items;
    expect(first?.root).toBeNull();
    expect(first?.dueAt).toBeNull();
    expect(episode?.root).toMatchObject({
      taskId: root.id,
      title: "Еженедельный разбор",
      projectId: forest.project.id,
    });
    expect(episode?.dueAt).toBe(overdueAt.toISOString());
    expect(review?.root).toMatchObject({
      taskId: late.id,
      projectId: forest.project.id,
    });
    expect(review?.dueAt).toBe(`${isoDay(-1)}T00:00:00.000Z`);
    expect(items.every((item) => item.hot === false)).toBe(true);
  });

  it("keeps the list when a review date was edited past the schema", async () => {
    const forest = await createForest();
    const empty = await card(forest, "Принято: пустая дата");
    await setPermanence(forest, empty.id, "accepted", accepted("—", ""));
    const wrong = await card(forest, "Принято: 30 февраля");
    await setPermanence(
      forest,
      wrong.id,
      "accepted",
      accepted("—", "2024-02-30"),
    );

    const fires = await forest.owner("/fires");
    expect(fires.status).toBe(200);
    const items = fires.body.items as Fire[];
    expect(items.map((item) => [item.taskId, item.reason])).toEqual([
      [wrong.id, "review_due"],
    ]);
  });

  it("hides the root of a moved episode from a member who may not open it", async () => {
    const forest = await createForest();
    const ws = forest.workspace.id;
    const { project: closed } = await createProjectFixture({ workspaceId: ws });
    const [root] = await db
      .insert(schema.taskTable)
      .values({
        projectId: closed.id,
        title: "Закрытый корень",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!root) throw new Error("root not created");
    await setPermanence(forest, root.id, "periodic", {
      interval: { days: 7 },
      from: "plan",
    });
    const overdue = await subtask(
      forest,
      root.id,
      "Эпизод в открытом проекте",
      new Date(Date.now() - DAY),
    );
    const member = await addRestrictedMember(ws);
    await db.insert(schema.workspaceMemberProjectTable).values({
      workspaceId: ws,
      userId: member.id,
      projectId: forest.project.id,
    });

    const owner = await forest.owner("/fires");
    expect(owner.body.items[0]).toMatchObject({
      taskId: overdue.id,
      reason: "episode_overdue",
      root: { taskId: root.id, projectId: closed.id },
    });
    const seen = await asMember(member)(`/forest/${ws}/fires`);
    expect(seen.status).toBe(200);
    expect(seen.body.items).toHaveLength(1);
    expect(seen.body.items[0]).toMatchObject({
      taskId: overdue.id,
      reason: "episode_overdue",
      root: null,
    });
    expect(JSON.stringify(seen.body).includes("Закрытый корень")).toBe(false);
  });

  it("masks the new items for a caller with a token", async () => {
    const forest = await createForest();
    const due = await card(forest, `Принято ${SECRET}`);
    await setPermanence(
      forest,
      due.id,
      "accepted",
      accepted("редко", isoDay(-1)),
    );

    const fires = await forest.agent("/fires");
    expect(fires.status).toBe(200);
    const text = JSON.stringify(fires.body);
    expect(text.includes(SECRET)).toBe(false);
    expect(text.includes(MARK)).toBe(true);
  });
});

describe("API integration: known issues in the context pack (TB-45 rule 9)", () => {
  beforeEach(resetTestDatabase);

  it("takes accepted cards of the tree first, then of the sector, no others", async () => {
    const forest = await createForest();
    const ws = forest.workspace.id;
    const rootA = await card(forest, "Дерево A", 1);
    const work = await card(forest, "Рабочая карточка", 2);
    await relate(rootA.id, work.id);
    const own = await card(forest, "Принято в дереве", 3);
    await relate(rootA.id, own.id);
    await setPermanence(forest, own.id, "accepted", {
      ...accepted("дорого чинить", isoDay(30)),
      boundary: "только архив",
    });

    const rootB = await card(forest, "Дерево B", 4);
    await setPermanence(
      forest,
      rootB.id,
      "accepted",
      accepted("в секторе", isoDay(5)),
    );
    await sector(ws, "Сектор", [rootA.id, rootB.id]);

    const stranger = await card(forest, "Чужое дерево", 5);
    await setPermanence(
      forest,
      stranger.id,
      "accepted",
      accepted("далеко", isoDay(1)),
    );

    const pack = await forest.owner(`/cards/${work.id}/context`);
    expect(pack.status).toBe(200);
    const slug = forest.project.slug;
    expect(pack.body.knownIssues).toEqual([
      {
        key: `${slug}-3`,
        title: "Принято в дереве",
        reason: "дорого чинить",
        boundary: "только архив",
        reviewAt: isoDay(30),
        doNotFix: true,
      },
      expect.objectContaining({ key: `${slug}-4`, boundary: null }),
    ]);
    expect(pack.body.truncated).not.toContain("knownIssues");
  });

  it("finds an accepted card deep in a sector tree, not under another root", async () => {
    const forest = await createForest();
    const ws = forest.workspace.id;
    const rootA = await card(forest, "Дерево A", 1);
    const work = await card(forest, "Рабочая карточка", 2);
    await relate(rootA.id, work.id);
    const rootB = await card(forest, "Дерево B", 3);
    const mid = await card(forest, "Ветка B", 4);
    await relate(rootB.id, mid.id);
    const deep = await card(forest, "Принято глубоко в B", 5);
    await relate(mid.id, deep.id);
    await setPermanence(
      forest,
      deep.id,
      "accepted",
      accepted("глубоко", isoDay(3)),
    );
    await sector(ws, "Сектор", [rootA.id, rootB.id]);
    const rootC = await card(forest, "Дерево C вне сектора", 6);
    const underC = await card(forest, "Принято в C", 7);
    await relate(rootC.id, underC.id);
    await setPermanence(
      forest,
      underC.id,
      "accepted",
      accepted("в C", isoDay(1)),
    );

    const pack = await forest.owner(`/cards/${work.id}/context`);
    expect(pack.status).toBe(200);
    expect(pack.body.knownIssues.map((i: { key: string }) => i.key)).toEqual([
      `${forest.project.slug}-5`,
    ]);
  });

  it("answers the pack without known issues when their read fails", async () => {
    const forest = await createForest();
    const root = await card(forest, "Дерево");
    const work = await card(forest, "Рабочая карточка");
    await relate(root.id, work.id);
    vi.mocked(loadKnownIssues).mockRejectedValueOnce(new Error("timeout"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const pack = await forest.owner(`/cards/${work.id}/context`);
    error.mockRestore();
    expect(pack.status).toBe(200);
    expect(pack.body.id).toBe(work.id);
    expect(pack.body.knownIssues).toEqual([]);
    expect(pack.body.truncated).toContain("knownIssues");
  });

  it("holds at most 10 and grows the pack by at most 4 KB", async () => {
    const forest = await createForest();
    const root = await card(forest, "Большое дерево");
    const work = await card(forest, "Рабочая карточка");
    await relate(root.id, work.id);
    const reason = "длинная причина ".repeat(125).slice(0, 2000);
    for (let i = 0; i < 12; i++) {
      const issue = await card(forest, `Принятая ${i} ${"т".repeat(300)}`);
      await relate(root.id, issue.id);
      await setPermanence(forest, issue.id, "accepted", {
        ...accepted(reason, isoDay(10 + i)),
        boundary: "граница ".repeat(63).slice(0, 500),
      });
    }

    const pack = await forest.owner(`/cards/${work.id}/context`);
    expect(pack.status).toBe(200);
    expect(pack.body.knownIssues.length).toBeLessThanOrEqual(10);
    expect(pack.body.truncated).toContain("knownIssues");
    const { knownIssues: _known, ...rest } = pack.body;
    const without = {
      ...rest,
      truncated: rest.truncated.filter((s: string) => s !== "knownIssues"),
    };
    const size = (value: unknown) =>
      new TextEncoder().encode(JSON.stringify(value)).length;
    expect(size(pack.body) - size(without)).toBeLessThanOrEqual(4096);
  });

  it("masks known issues for a caller with a token", async () => {
    const forest = await createForest();
    const root = await card(forest, "Дерево");
    const work = await card(forest, "Рабочая карточка");
    await relate(root.id, work.id);
    const issue = await card(forest, "Принято");
    await relate(root.id, issue.id);
    await setPermanence(
      forest,
      issue.id,
      "accepted",
      accepted(`ключ в логе ${SECRET}`, isoDay(10)),
    );

    const pack = await forest.agent(`/cards/${work.id}/context`);
    expect(pack.status).toBe(200);
    expect(pack.body.knownIssues).toHaveLength(1);
    const text = JSON.stringify(pack.body.knownIssues);
    expect(text.includes(SECRET)).toBe(false);
    expect(text.includes(MARK)).toBe(true);
  });
});
