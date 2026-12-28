import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import {
  cardMetaTable,
  sessionWorkStateTable,
  taskLeaseTable,
} from "../../apps/api/src/database/forest-schema";
import {
  planStore,
  setNamedLimitForTests,
} from "../../apps/api/src/forest/owner-queue/plan-store";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

async function board() {
  const { workspace } = await createWorkspaceMember({ role: "owner" });
  const { project } = await createProjectFixture({
    workspaceId: workspace.id,
    slug: "TB",
  });
  return { workspace, project };
}

async function card(
  projectId: string,
  number: number,
  status: string,
  extra: { updatedAt?: Date; completedAt?: Date } = {},
) {
  const [task] = await db
    .insert(schema.taskTable)
    .values({ projectId, title: `Card ${number}`, status, number, ...extra })
    .returning();
  return task;
}

async function lease(taskId: string, expiresAt: Date) {
  await db.insert(taskLeaseTable).values({
    taskId,
    holderId: "session-1",
    holderName: "agent",
    holderKind: "agent",
    expiresAt,
  });
}

describe("API integration: owner-queue plan store (TB-106)", () => {
  beforeEach(resetTestDatabase);
  afterEach(() => setNamedLimitForTests(null));

  it("resolves row cards in mapped workspaces only, any key case", async () => {
    const mine = await board();
    const other = await board();
    const now = new Date();
    await card(mine.project.id, 1, "in-review");
    await card(mine.project.id, 2, "done", {
      completedAt: new Date(now.getTime() - 3 * DAY),
    });
    await card(mine.project.id, 3, "archived");
    await card(other.project.id, 1, "done");

    const found = await planStore.resolve(
      [mine.workspace.id],
      [
        { ws: mine.workspace.slug, key: "TB-1" },
        { ws: mine.workspace.slug, key: "tb-2" },
        { ws: mine.workspace.slug, key: "TB-3" },
        { ws: mine.workspace.slug, key: "TB-404" },
        { ws: other.workspace.slug, key: "TB-1" },
      ],
    );

    expect([...found.keys()].sort()).toEqual(
      [1, 2, 3].map((n) => `${mine.workspace.slug}/TB-${n}`),
    );
    expect(found.get(`${mine.workspace.slug}/TB-1`)).toEqual({
      status: "in-review",
      final: false,
      closedAt: null,
    });
    expect(found.get(`${mine.workspace.slug}/TB-2`)).toMatchObject({
      status: "done",
      final: true,
    });
    expect(found.get(`${mine.workspace.slug}/TB-3`)?.final).toBe(true);
  });

  it("lists cards that moved in 14 days for the off-plan row (F8)", async () => {
    const mine = await board();
    const other = await board();
    const now = new Date();
    const bug = await card(mine.project.id, 1, "in-review");
    await db.insert(cardMetaTable).values({
      taskId: bug.id,
      workspaceId: mine.workspace.id,
      kind: "bug",
      severity: "high",
      updatedBy: "import",
    });
    await card(mine.project.id, 2, "done", {
      completedAt: new Date(now.getTime() - 2 * DAY),
    });
    await card(mine.project.id, 3, "done", {
      completedAt: new Date(now.getTime() - 20 * DAY),
    });
    await card(mine.project.id, 4, "to-do");
    await card(mine.project.id, 5, "in-progress", {
      updatedAt: new Date(now.getTime() - 20 * DAY),
    });
    await card(other.project.id, 6, "in-progress");

    const recent = await planStore.recent(
      new Map([[mine.workspace.id, "taibe"]]),
      new Date(now.getTime() - 14 * DAY),
    );

    expect(recent.map((c) => c.key).sort()).toEqual(["TB-1", "TB-2"]);
    expect(recent.find((c) => c.key === "TB-1")).toMatchObject({
      ws: mine.workspace.slug,
      product: "taibe",
      title: "Card 1",
      bug: true,
      level: "high",
      status: "in-review",
      final: false,
    });
    expect(recent.find((c) => c.key === "TB-2")).toMatchObject({
      bug: false,
      final: true,
    });
  });

  it("finds in-progress cards without a live lease and without updates for 24 h (F9)", async () => {
    const mine = await board();
    const now = new Date();
    const stale = new Date(now.getTime() - 30 * HOUR);
    await card(mine.project.id, 1, "in-progress", { updatedAt: stale });
    const leased = await card(mine.project.id, 2, "in-progress", {
      updatedAt: stale,
    });
    await lease(leased.id, new Date(now.getTime() + HOUR));
    const lapsed = await card(mine.project.id, 3, "in-progress", {
      updatedAt: stale,
    });
    await lease(lapsed.id, new Date(now.getTime() - HOUR));
    await card(mine.project.id, 4, "in-progress", {
      updatedAt: new Date(now.getTime() - HOUR),
    });
    await card(mine.project.id, 5, "in-review", { updatedAt: stale });

    const abandoned = await planStore.abandoned([mine.workspace.id], now);

    expect([...abandoned].sort()).toEqual(
      [1, 3].map((n) => `${mine.workspace.slug}/TB-${n}`),
    );
  });

  it("finds the cards the owner named by key in mapped workspaces (TB-107)", async () => {
    const mine = await board();
    const unmapped = await board();
    await card(mine.project.id, 1, "to-do");
    await card(mine.project.id, 2, "done", { completedAt: new Date() });
    await card(unmapped.project.id, 3, "to-do");

    const named = await planStore.named(
      new Map([[mine.workspace.id, "hr-helper"]]),
      ["TB-1", "TB-2", "TB-3", "TB-404"],
    );

    expect(named.map((c) => c.key).sort()).toEqual(["TB-1", "TB-2"]);
    expect(named.find((c) => c.key === "TB-2")).toMatchObject({
      ws: mine.workspace.slug,
      product: "hr-helper",
      final: true,
    });
  });

  it("filters named cards by exact number and slug pairs, and logs a cut search (TB-174)", async () => {
    const mine = await board();
    const app = await createProjectFixture({
      workspaceId: mine.workspace.id,
      slug: "APP",
    });
    await card(mine.project.id, 1, "to-do");
    await card(mine.project.id, 2, "to-do");
    await card(app.project.id, 1, "to-do");
    await card(app.project.id, 2, "to-do");
    const products = new Map([[mine.workspace.id, "hr-helper"]]);

    const exact = await planStore.named(products, ["TB-2", "APP-1"]);
    expect(exact.map((c) => c.key).sort()).toEqual(["APP-1", "TB-2"]);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setNamedLimitForTests(1);
    const cut = await planStore.named(products, ["TB-2", "APP-1"]);
    expect(cut).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("named cards hit the limit 1"),
    );
    warn.mockRestore();
  });

  it("counts cards closed in 14 days per plan product (TB-112 pace)", async () => {
    const mine = await board();
    const other = await board();
    const unmapped = await board();
    const now = new Date();
    const ago = (days: number) => new Date(now.getTime() - days * DAY);
    await card(mine.project.id, 1, "done", { completedAt: ago(3) });
    await card(mine.project.id, 2, "closed", { completedAt: ago(1) });
    await card(mine.project.id, 3, "done", { completedAt: ago(20) });
    await card(mine.project.id, 4, "to-do");
    await card(mine.project.id, 5, "in-review");
    await card(other.project.id, 1, "done", { completedAt: ago(2) });
    await card(unmapped.project.id, 1, "done", { completedAt: ago(2) });

    const closed = await planStore.closed(
      new Map([
        [mine.workspace.id, "taibe"],
        [other.workspace.id, "hr-helper"],
      ]),
      ago(14),
    );

    expect(Object.fromEntries(closed)).toEqual({ taibe: 2, "hr-helper": 1 });
  });

  it("keeps a card off the list while a comment or a work_state is younger than 24 h (SE-165)", async () => {
    const mine = await board();
    const now = new Date();
    const stale = new Date(now.getTime() - 30 * HOUR);
    const fresh = new Date(now.getTime() - HOUR);
    const comment = (taskId: string, type: string, createdAt: Date) =>
      db
        .insert(schema.activityTable)
        .values({ taskId, type, content: "still on it", createdAt });
    const workState = (taskId: string, actorId: string, updatedAt: Date) =>
      db.insert(sessionWorkStateTable).values({
        workspaceId: mine.workspace.id,
        actorId,
        actorName: actorId,
        actorKind: "agent",
        taskId,
        step: "tests",
        updatedAt,
      });
    const commented = await card(mine.project.id, 1, "in-progress", {
      updatedAt: stale,
    });
    await comment(commented.id, "comment", fresh);
    const working = await card(mine.project.id, 2, "in-progress", {
      updatedAt: stale,
    });
    await workState(working.id, "session-2", fresh);
    const oldComment = await card(mine.project.id, 3, "in-progress", {
      updatedAt: stale,
    });
    await comment(oldComment.id, "comment", stale);
    const oldState = await card(mine.project.id, 4, "in-progress", {
      updatedAt: stale,
    });
    await workState(oldState.id, "session-4", stale);
    // Only a comment counts: other activity rows come with an edit of the task.
    const otherActivity = await card(mine.project.id, 5, "in-progress", {
      updatedAt: stale,
    });
    await comment(otherActivity.id, "status_changed", fresh);
    await card(mine.project.id, 6, "in-progress", { updatedAt: stale });

    const abandoned = await planStore.abandoned([mine.workspace.id], now);

    expect([...abandoned].sort()).toEqual(
      [3, 4, 5, 6].map((n) => `${mine.workspace.slug}/TB-${n}`),
    );
  });
});
