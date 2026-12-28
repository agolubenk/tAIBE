import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import {
  agentJournalTable,
  cardMetaTable,
  ownerApprovalTable,
} from "../../apps/api/src/database/forest-schema";
import { setHistoryActor } from "../../apps/api/src/forest/history/history-fields";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { addTask, createForest, requestApproval } from "./helpers/forest";

// R-023 S43-1 (TB-43): the rollback of everything one key did in a period.
// Edits are written as the actor straight to the tables, the way the history
// triggers see any write; the rollback under test goes through the routes.

type Forest = Awaited<ReturnType<typeof createForest>>;
type Body = Record<string, unknown>;

const PLAN = "/actors/rollback-plan";
const ROLLBACK = "/actors/rollback";

async function keyId(forest: Forest) {
  const [key] = await db
    .select({ id: schema.apikeyTable.id })
    .from(schema.apikeyTable)
    .where(eq(schema.apikeyTable.referenceId, forest.ownerId));
  if (!key) throw new Error("the forest has no key");
  return key.id;
}

async function disableKey(id: string) {
  await db
    .update(schema.apikeyTable)
    .set({ enabled: false })
    .where(eq(schema.apikeyTable.id, id));
}

// The database clock writes created_at: `since` is its next millisecond, so
// an edit before it stays out and an edit after it is in.
async function dbNow() {
  const result = await db.execute(
    sql`select ceil(extract(epoch from clock_timestamp()) * 1000)::bigint as ms`,
  );
  const since = new Date(Number((result.rows[0] as { ms: unknown }).ms));
  await new Promise((resolve) => setTimeout(resolve, 3));
  return since;
}

async function editAs(
  actorId: string,
  taskId: string,
  set: Partial<typeof schema.taskTable.$inferInsert>,
) {
  await db.transaction(async (tx) => {
    await setHistoryActor(tx, actorId);
    await tx
      .update(schema.taskTable)
      .set(set)
      .where(eq(schema.taskTable.id, taskId));
  });
}

async function metaAs(
  actorId: string,
  workspaceId: string,
  taskId: string,
  set: {
    branch?: string | null;
    executor?: string | null;
    backlogId?: string | null;
  },
) {
  await db
    .insert(cardMetaTable)
    .values({ taskId, workspaceId, updatedBy: actorId, ...set })
    .onConflictDoNothing({ target: cardMetaTable.taskId });
  await db
    .update(cardMetaTable)
    .set({ updatedBy: actorId, updatedAt: new Date(), ...set })
    .where(eq(cardMetaTable.taskId, taskId));
}

async function task(id: string) {
  const [row] = await db
    .select()
    .from(schema.taskTable)
    .where(eq(schema.taskTable.id, id));
  return row;
}

async function journal(action: string, outcome: string) {
  return db
    .select()
    .from(agentJournalTable)
    .where(
      and(
        eq(agentJournalTable.action, action),
        eq(agentJournalTable.outcome, outcome),
      ),
    );
}

const period = (since: Date, extra: Body = {}) => ({
  since: since.toISOString(),
  ...extra,
});

async function plan(forest: Forest, actor: string, since: Date) {
  const res = await forest.owner(PLAN, period(since, { actor }));
  expect(res.status).toBe(200);
  return res.body;
}

async function rollback(
  forest: Forest,
  actor: string,
  since: Date,
  expectEdits: number,
) {
  return forest.owner(ROLLBACK, period(since, { actor, expectEdits }));
}

describe("API integration: rollback of one actor (R-023 S43-1)", () => {
  beforeEach(resetTestDatabase);

  it("reverts the actor's task and card-field edits and keeps the owner's (AC-1, AC-7 rule)", async () => {
    const forest = await createForest();
    const actor = `key:${await keyId(forest)}`;
    const a = await addTask(forest.project.id, "A");
    const b = await addTask(forest.project.id, "B");
    if (!a || !b) throw new Error("no tasks");
    await editAs(`${actor}:s1`, a.id, { title: "A before T" });
    const since = await dbNow();

    await editAs(`${actor}:s1`, a.id, { title: "A by agent" });
    await editAs(`${actor}:s1`, a.id, { priority: "high" });
    await editAs(`${actor}:s1`, b.id, { title: "B by agent" });
    await metaAs(`${actor}:s1`, forest.workspace.id, b.id, {
      branch: "leak/branch",
    });
    const owner = await forest.ownerApi("PUT", `/task/due-date/${a.id}`, {
      dueDate: "2026-12-24T10:00:00.000Z",
    });
    expect(owner.status).toBe(200);
    await disableKey(actor.slice(4));

    const planned = await plan(forest, actor, since);
    expect(planned.counts).toEqual({
      revert: 4,
      already: 0,
      conflict: 0,
      fixed: 0,
    });
    expect(planned.cards).toBe(2);
    expect(planned.status).toBe("off");
    // No journal entry names this key: the plan shows its id.
    expect(planned.actorName).toBe(actor);

    const done = await rollback(forest, actor, since, 4);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
      counts: { reverted: 4, conflict: 0, failed: 0 },
      remaining: 0,
    });
    expect(await task(a.id)).toMatchObject({
      title: "A before T",
      priority: a.priority,
      dueDate: new Date("2026-12-24T10:00:00.000Z"),
    });
    expect((await task(b.id))?.title).toBe("B");
    const [meta] = await db
      .select()
      .from(cardMetaTable)
      .where(eq(cardMetaTable.taskId, b.id));
    expect(meta?.branch).toBeNull();
    expect(await journal("card.rollback", "allowed")).toHaveLength(4);
    const calls = await journal("card.rollback.actor", "allowed");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.detail).toMatch(
      new RegExp(
        `^actor ${actor} since .+: reverted 4, already 0, conflict 0, fixed 0, failed 0, remaining 0$`,
      ),
    );
  });

  it("keeps a field the owner changed after the actor, names the card (AC-2), then finds the rest already undone (AC-3)", async () => {
    const forest = await createForest();
    const actor = `key:${await keyId(forest)}`;
    const t = await addTask(forest.project.id, "Title");
    if (!t) throw new Error("no task");
    const since = await dbNow();
    await editAs(actor, t.id, { title: "Agent title" });
    await editAs(actor, t.id, { priority: "urgent" });
    const owner = await forest.ownerApi("PUT", `/task/title/${t.id}`, {
      title: "Owner title",
    });
    expect(owner.status).toBe(200);
    await disableKey(actor.slice(4));

    const planned = await plan(forest, actor, since);
    expect(planned.counts).toMatchObject({ revert: 1, conflict: 1 });

    const done = await rollback(forest, actor, since, 1);
    expect(done.status).toBe(200);
    expect(done.body.counts).toMatchObject({ reverted: 1, conflict: 1 });
    expect(done.body.cards).toEqual([
      expect.objectContaining({
        taskId: t.id,
        ok: true,
        conflicts: [expect.objectContaining({ reason: expect.any(String) })],
      }),
    ]);
    expect(await task(t.id)).toMatchObject({
      title: "Owner title",
      priority: t.priority,
    });

    const again = await plan(forest, actor, since);
    expect(again.counts).toMatchObject({ revert: 0, already: 1, conflict: 1 });
  });

  it("plans a chain of one actor's edits on one field as reverts (AC-3a)", async () => {
    const forest = await createForest();
    const actor = `key:${await keyId(forest)}`;
    const t = await addTask(forest.project.id, "x");
    if (!t) throw new Error("no task");
    const since = await dbNow();
    await editAs(actor, t.id, { title: "y" });
    await editAs(actor, t.id, { title: "z" });
    await disableKey(actor.slice(4));

    const planned = await plan(forest, actor, since);
    expect(planned.counts).toMatchObject({ revert: 2, conflict: 0 });
    const done = await rollback(forest, actor, since, 2);
    expect(done.status).toBe(200);
    expect((await task(t.id))?.title).toBe("x");
  });

  it("names the cards of the plan and of the rollback (TB-43 S43-2 cardRefs)", async () => {
    const forest = await createForest();
    const actor = `key:${await keyId(forest)}`;
    const first = await addTask(forest.project.id, "Первая");
    const second = await addTask(forest.project.id, "Вторая");
    if (!first || !second) throw new Error("no task");
    const since = await dbNow();
    await editAs(actor, first.id, { title: "Первая 2" });
    await editAs(actor, second.id, { title: "Вторая 2" });
    await disableKey(actor.slice(4));
    type Ref = { taskId: string; title: string; projectId: string };
    const ids = (refs: Ref[]) => refs.map((ref) => ref.taskId).sort();
    const both = [first.id, second.id].sort();

    const planned = await plan(forest, actor, since);
    const refs = planned.cardRefs as Ref[];
    expect(ids(refs)).toEqual(both);
    expect(refs.every((ref) => ref.projectId === forest.project.id)).toBe(true);
    expect(refs.find((ref) => ref.taskId === first.id)?.title).toBe("Первая 2");

    const done = await rollback(forest, actor, since, 2);
    expect(done.status).toBe(200);
    const after = done.body.cardRefs as Ref[];
    expect(ids(after)).toEqual(both);
    expect(after.find((ref) => ref.taskId === first.id)?.title).toBe("Первая");
  });

  it("refuses the rollback while the key is enabled, still builds the plan (AC-4)", async () => {
    const forest = await createForest();
    const actor = `key:${await keyId(forest)}`;
    const t = await addTask(forest.project.id, "x");
    if (!t) throw new Error("no task");
    const since = await dbNow();
    await editAs(actor, t.id, { title: "y" });

    const planned = await plan(forest, actor, since);
    expect(planned.status).toBe("active");
    const refused = await rollback(forest, actor, since, 1);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain("actor_active");
    expect((await task(t.id))?.title).toBe("y");
    expect(await journal("card.rollback.actor", "denied")).toHaveLength(1);
  });

  it("refuses an agent and a member on both routes and journals it (AC-5)", async () => {
    const forest = await createForest();
    const actor = `key:${await keyId(forest)}`;
    const since = new Date().toISOString();
    for (const path of [PLAN, ROLLBACK]) {
      const res = await forest.agent(path, {
        actor,
        since,
        expectEdits: 0,
      });
      expect(res.status).toBe(403);
    }

    const [member] = await db
      .insert(schema.userTable)
      .values({
        id: `user-${randomUUID()}`,
        email: `${randomUUID()}@example.com`,
        emailVerified: true,
        name: "Member",
      })
      .returning();
    if (!member) throw new Error("no member");
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: forest.workspace.id,
      userId: member.id,
      role: "member",
      joinedAt: new Date(),
    });
    mockAuthenticatedSession(
      member as Parameters<typeof mockAuthenticatedSession>[0],
    );
    const { app } = createApp();
    const res = await app.request(`/api/forest/${forest.workspace.id}${PLAN}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actor, since }),
    });
    expect(res.status).toBe(403);
    expect(await journal("card.rollback.actor", "denied")).toHaveLength(3);
  });

  it("finds every session label of one key and no other key (AC-6), and leaves other workspaces (rule 8)", async () => {
    const forest = await createForest();
    const id = await keyId(forest);
    const actor = `key:${id}`;
    const t = await addTask(forest.project.id, "x");
    if (!t) throw new Error("no task");
    const since = await dbNow();
    await editAs(`${actor}:s1`, t.id, { title: "s1" });
    await editAs(`${actor}:s2`, t.id, { priority: "high" });
    await editAs(`key:${id}X:s1`, t.id, { description: "another key" });

    const other = await createForest();
    const far = await addTask(other.project.id, "far");
    if (!far) throw new Error("no task");
    await editAs(`${actor}:s1`, far.id, { title: "far by agent" });

    const planned = await plan(forest, `${actor}:s2`, since);
    expect(planned.actor).toBe(actor);
    expect(planned.counts.revert).toBe(2);
    expect(planned.editsElsewhere).toBe(1);
    await disableKey(id);
    const done = await rollback(forest, actor, since, 2);
    expect(done.body.counts.reverted).toBe(2);
    expect(await task(t.id)).toMatchObject({
      title: "x",
      description: "another key",
    });
    expect((await task(far.id))?.title).toBe("far by agent");
  });

  it("lists the cards the actor created and deletes none (AC-7)", async () => {
    const forest = await createForest();
    const actor = `key:${await keyId(forest)}`;
    const since = await dbNow();
    const created = await forest.agentApi(
      "POST",
      `/task/${forest.project.id}`,
      {
        title: "Agent card",
        description: "Agent notes",
        priority: "low",
        status: "to-do",
      },
      {},
      "s1",
    );
    expect(created.status).toBe(200);

    const planned = await plan(forest, actor, since);
    expect(planned.created).toEqual({ items: [created.body.id], total: 1 });
    await disableKey(actor.slice(4));
    const done = await rollback(forest, actor, since, planned.counts.revert);
    expect(done.status).toBe(200);
    expect(await task(String(created.body.id))).toBeDefined();
  });

  it("rejects the actor's open approvals the owner's way and keeps decided ones (AC-8)", async () => {
    const forest = await createForest();
    const actor = `key:${await keyId(forest)}`;
    const t = await addTask(forest.project.id, "x");
    if (!t) throw new Error("no task");
    const since = await dbNow();
    const open = await forest.agent(
      "/approvals",
      {
        action: "set_priority",
        targetId: t.id,
        value: "high",
        reason: "agent asks",
      },
      "s1",
    );
    expect(open.status).toBe(200);
    const decidedId = await requestApproval(
      forest,
      "set_priority",
      t.id,
      "urgent",
    );
    const no = await forest.owner(`/approvals/${decidedId}/decide`, {
      decision: "rejected",
    });
    expect(no.status).toBe(200);
    const [decidedBefore] = await db
      .select()
      .from(ownerApprovalTable)
      .where(eq(ownerApprovalTable.id, decidedId));

    const planned = await plan(forest, actor, since);
    expect(planned.pendingApprovals).toBe(1);
    await disableKey(actor.slice(4));
    const done = await rollback(forest, actor, since, 0);
    expect(done.status).toBe(200);
    expect(done.body.approvalsRejected).toBe(1);

    const [openAfter] = await db
      .select()
      .from(ownerApprovalTable)
      .where(eq(ownerApprovalTable.id, String(open.body.id)));
    expect(openAfter).toMatchObject({ status: "rejected", decidedVia: "ui" });
    const [decidedAfter] = await db
      .select()
      .from(ownerApprovalTable)
      .where(eq(ownerApprovalTable.id, decidedId));
    expect(decidedAfter).toEqual(decidedBefore);
  });

  it("refuses a rollback when the actor wrote again after the plan (AC-9)", async () => {
    const forest = await createForest();
    const actor = `key:${await keyId(forest)}`;
    const t = await addTask(forest.project.id, "x");
    if (!t) throw new Error("no task");
    const since = await dbNow();
    await editAs(actor, t.id, { title: "y" });
    await disableKey(actor.slice(4));
    const planned = await plan(forest, actor, since);

    await editAs(`${actor}:late`, t.id, { priority: "urgent" });
    const refused = await rollback(forest, actor, since, planned.counts.revert);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain("plan_changed");
    expect((await task(t.id))?.title).toBe("y");
  });

  it("leaves the status of a card that became a permanent question (TB-45 rule 1) and rolls back the rest", async () => {
    const forest = await createForest();
    const actor = `key:${await keyId(forest)}`;
    const held = await addTask(forest.project.id, "Held");
    const free = await addTask(forest.project.id, "Free");
    if (!held || !free) throw new Error("no tasks");
    const since = await dbNow();
    await editAs(`${actor}:s1`, held.id, { status: "in-progress" });
    await editAs(`${actor}:s1`, free.id, { status: "in-progress" });
    await db.insert(cardMetaTable).values({
      taskId: held.id,
      workspaceId: forest.workspace.id,
      updatedBy: "owner",
      permanence: "focus",
      permanenceParams: { state: "dormant" },
    });
    await disableKey(actor.slice(4));

    const done = await rollback(forest, actor, since, 2);
    expect(done.status).toBe(200);
    const cards = done.body.cards as { taskId: string }[];
    expect(cards.find((card) => card.taskId === held.id)).toMatchObject({
      ok: false,
      reverted: 0,
      error: expect.stringContaining("permanent"),
    });
    expect(cards.find((card) => card.taskId === free.id)).toMatchObject({
      ok: true,
      reverted: 1,
    });
    expect((await task(held.id))?.status).toBe("in-progress");
    expect((await task(free.id))?.status).toBe(free.status);
  });

  it("rolls back 250 edits in two portions (AC-10)", async () => {
    const forest = await createForest();
    const actor = `key:${await keyId(forest)}`;
    const ids: string[] = [];
    for (let i = 0; i < 250; i++) {
      const t = await addTask(forest.project.id, `t${i}`);
      if (t) ids.push(t.id);
    }
    const since = await dbNow();
    for (const id of ids) await editAs(actor, id, { title: "agent" });
    await disableKey(actor.slice(4));

    const planned = await plan(forest, actor, since);
    expect(planned.counts.revert).toBe(250);
    const first = await rollback(forest, actor, since, 250);
    expect(first.status).toBe(200);
    expect(first.body.remaining).toBe(50);
    const second = await rollback(forest, actor, since, 50);
    expect(second.status).toBe(200);
    expect(second.body.remaining).toBe(0);
    const left = await db
      .select({ id: schema.taskTable.id })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.title, "agent"));
    expect(left).toHaveLength(0);
  });

  it("does not report a net-no-op edit chain as reverted forever", async () => {
    const forest = await createForest();
    const actor = `key:${await keyId(forest)}`;
    const t = await addTask(forest.project.id, "x");
    if (!t) throw new Error("no task");
    const since = await dbNow();
    await editAs(actor, t.id, { title: "y" });
    await editAs(actor, t.id, { title: "x" });
    await disableKey(actor.slice(4));

    const planned = await plan(forest, actor, since);
    expect(planned.counts).toMatchObject({ revert: 0 });
    const first = await rollback(forest, actor, since, 0);
    expect(first.status).toBe(200);
    expect(first.body.counts).toMatchObject({ reverted: 0 });
    expect(first.body.remaining).toBe(0);
    expect((await task(t.id))?.title).toBe("x");
    const again = await rollback(forest, actor, since, 0);
    expect(again.body.counts).toMatchObject({ reverted: 0 });
  });

  it("writes nothing of a card whose meta restore fails after its task restore", async () => {
    const forest = await createForest();
    const actor = `key:${await keyId(forest)}`;
    const t = await addTask(forest.project.id, "x");
    const other = await addTask(forest.project.id, "o");
    if (!t || !other) throw new Error("no task");
    await metaAs(actor, forest.workspace.id, t.id, { backlogId: "A" });
    const since = await dbNow();
    await editAs(actor, t.id, { title: "y" });
    await metaAs(actor, forest.workspace.id, t.id, { backlogId: "B" });
    // The owner, not the actor, takes A: restoring A now fails on the unique index.
    await metaAs(forest.ownerId, forest.workspace.id, other.id, {
      backlogId: "A",
    });
    await disableKey(actor.slice(4));

    const res = await rollback(forest, actor, since, 2);
    expect(res.status).toBe(200);
    const card = (res.body.cards as { taskId: string; ok: boolean }[]).find(
      (c) => c.taskId === t.id,
    );
    expect(card?.ok).toBe(false);
    // The documented contract: a failed card wrote nothing, its title included.
    expect((await task(t.id))?.title).toBe("y");
  });

  it("rolls back a meta edit of a card that sits in a final column", async () => {
    const forest = await createForest();
    const actor = `key:${await keyId(forest)}`;
    const t = await addTask(forest.project.id, "x");
    if (!t) throw new Error("no task");
    await metaAs(actor, forest.workspace.id, t.id, { branch: "b1" });
    const since = await dbNow();
    await metaAs(actor, forest.workspace.id, t.id, { branch: "b2" });
    await db
      .update(schema.taskTable)
      .set({ status: "done" })
      .where(eq(schema.taskTable.id, t.id));
    await disableKey(actor.slice(4));

    const res = await rollback(forest, actor, since, 1);
    expect(res.status).toBe(200);
    expect(res.body.counts).toMatchObject({ reverted: 1, failed: 0 });
    const [meta] = await db
      .select()
      .from(cardMetaTable)
      .where(eq(cardMetaTable.taskId, t.id));
    expect(meta?.branch).toBe("b1");
  });

  it("reports a card whose edits are all conflicts", async () => {
    const forest = await createForest();
    const actor = `key:${await keyId(forest)}`;
    const t = await addTask(forest.project.id, "x");
    if (!t) throw new Error("no task");
    const since = await dbNow();
    await editAs(actor, t.id, { title: "y" });
    await editAs(forest.ownerId, t.id, { title: "p" });
    await disableKey(actor.slice(4));

    const res = await rollback(forest, actor, since, 1);
    expect(res.status).toBe(200);
    expect(res.body.counts).toMatchObject({ conflict: 1 });
    expect((res.body.cards as unknown[]).length).toBe(1);
  });
});
