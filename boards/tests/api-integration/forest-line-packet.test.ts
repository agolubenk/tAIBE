import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { auth } from "../../apps/api/src/auth";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import {
  agentJournalTable,
  ownerApprovalTable,
  sessionWorkStateTable,
  taskLeaseTable,
} from "../../apps/api/src/database/forest-schema";
import { defaultCounter } from "../../packages/agent-format/src/index";
import { addTask, createForest } from "./helpers/forest";
import { resetTestDatabase } from "./helpers/database";

type Card = {
  taskId: string;
  key: string | null;
  title: string;
  live: boolean;
};
type Packet = {
  state: {
    step: string;
    branch: string | null;
    waiting: string | null;
    taskId: string | null;
    updatedAt: string;
  } | null;
  cards: { items: Card[]; total: number };
  approvals: { items: Array<{ id: string; action: string }>; total: number };
  sections: Record<string, string>;
  fingerprint: string;
  builtAt: string;
  line: { id: string; name: string; kind: string };
  queue: { tool: string; args: { collection: string; session: string } };
  lastAck: { at: string; actorId: string; actorName: string } | null;
};

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

async function lineKeyId() {
  const [row] = await db.select().from(schema.apikeyTable);
  if (!row) throw new Error("api key not created");
  return row.id;
}

function setState(
  forest: Awaited<ReturnType<typeof createForest>>,
  session: string,
  body: unknown,
) {
  return forest.agentApi(
    "PUT",
    `/forest/${forest.workspace.id}/work-state`,
    body,
    {},
    session,
  );
}

describe("API integration: line handoff packet (TB-139)", () => {
  beforeEach(resetTestDatabase);

  it("collects live, expired and released leases and the state card, keeps stable fingerprints and redacts", async () => {
    const forest = await createForest();
    const session = "last-shift";
    const lineId = `key:${await lineKeyId()}:${session}`;
    const live = await addTask(forest.project.id, "Live lease");
    const expired = await addTask(forest.project.id, "Expired lease");
    const released = await addTask(forest.project.id, "Released lease");
    const stateCard = await addTask(forest.project.id, "State card");
    if (!live || !expired || !released || !stateCard) throw new Error("tasks");

    const leased = async (taskId: string) => {
      const res = await forest.agent("/leases", { taskId }, session);
      expect(res.status).toBe(200);
      return res.body as { fencingToken: number };
    };
    await leased(live.id);
    await leased(expired.id);
    const grant = await leased(released.id);
    await db
      .update(taskLeaseTable)
      .set({ expiresAt: new Date(Date.now() - 2 * 60 * 60 * 1000) })
      .where(eq(taskLeaseTable.taskId, expired.id));
    const release = await forest.agent(
      "/leases/release",
      { taskId: released.id, fencingToken: grant.fencingToken },
      session,
    );
    expect(release.status).toBe(200);
    const state = await setState(forest, session, {
      step: "Пишу тест",
      taskId: stateCard.id,
    });
    expect(state.status).toBe(200);

    const get = async () => {
      const res = await forest.agent(
        `/line-packet?line=${encodeURIComponent(lineId)}`,
        undefined,
        session,
      );
      expect(res.status).toBe(200);
      return res.body as Packet;
    };
    const first = await get();
    expect(first.line).toEqual({
      id: lineId,
      name: session,
      kind: "key",
    });
    expect(first.queue.args.session).toBe(session);
    expect(first.state?.taskId).toBe(stateCard.id);
    expect(first.cards.total).toBe(4);
    expect(first.cards.items.map((card) => [card.taskId, card.live])).toEqual([
      [live.id, true],
      [stateCard.id, false],
      [expired.id, false],
      [released.id, false],
    ]);

    // A rebuilt packet has the same fingerprint, and updatedAt is not part of it.
    const second = await get();
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(second.sections).toEqual(first.sections);
    await db
      .update(sessionWorkStateTable)
      .set({ updatedAt: new Date(Date.now() + 60_000) })
      .where(eq(sessionWorkStateTable.actorId, lineId));
    expect((await get()).fingerprint).toBe(first.fingerprint);

    // Secrets in the state text never leave the server.
    const secret = `ghp_${"Q1w2E3r4".repeat(4)}`;
    await setState(forest, session, {
      step: `Ключ ${secret}`,
      taskId: stateCard.id,
    });
    const masked = await get();
    expect(masked.state?.step).toContain("[REDACTED:");
    expect(JSON.stringify(masked)).not.toContain(secret);
    // The section hash is over the redacted value, not the raw secret.
    expect(masked.sections.state).toBe(
      sha256({
        step: masked.state?.step,
        branch: masked.state?.branch ?? null,
        waiting: masked.state?.waiting ?? null,
        taskId: masked.state?.taskId ?? null,
      }),
    );
  });

  it("acknowledges the packet, journals each card and the actor, is idempotent, and reports stale sections", async () => {
    const forest = await createForest();
    const session = "last-shift";
    const lineId = `key:${await lineKeyId()}:${session}`;
    const cardA = await addTask(forest.project.id, "A");
    const cardB = await addTask(forest.project.id, "B");
    if (!cardA || !cardB) throw new Error("tasks");
    expect(
      (await forest.agent("/leases", { taskId: cardA.id }, session)).status,
    ).toBe(200);
    expect(
      (await setState(forest, session, { step: "Делаю A", taskId: cardB.id }))
        .status,
    ).toBe(200);
    const leaseBefore = await db
      .select()
      .from(taskLeaseTable)
      .where(eq(taskLeaseTable.taskId, cardA.id));

    const packet = (
      await forest.agent(
        `/line-packet?line=${encodeURIComponent(lineId)}`,
        undefined,
        session,
      )
    ).body as Packet;
    expect(packet.cards.total).toBe(2);

    const ack = await forest.agent(
      "/line-packet/ack",
      {
        line: lineId,
        fingerprint: packet.fingerprint,
        sections: packet.sections,
        builtAt: packet.builtAt,
      },
      session,
    );
    expect(ack.status).toBe(200);
    expect(ack.body).toMatchObject({
      status: "ok",
      acknowledged: 2,
      repeated: false,
    });
    const journal = async () =>
      (await db.select().from(agentJournalTable)).filter(
        (row) => row.action === "handoff.ack" && row.outcome === "allowed",
      );
    const rows = await journal();
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.targetType).sort()).toEqual([
      "actor",
      "task",
      "task",
    ]);

    const again = await forest.agent(
      "/line-packet/ack",
      {
        line: lineId,
        fingerprint: packet.fingerprint,
        sections: packet.sections,
        builtAt: packet.builtAt,
      },
      session,
    );
    expect(again.body).toMatchObject({
      status: "ok",
      acknowledged: 0,
      repeated: true,
    });
    expect(await journal()).toHaveLength(3);
    const afterAck = (
      await forest.agent(
        `/line-packet?line=${encodeURIComponent(lineId)}`,
        undefined,
        session,
      )
    ).body as Packet;
    expect(afterAck.lastAck?.actorId).toBe(lineId);

    // The lease is not changed by read or ack.
    const leaseAfter = await db
      .select()
      .from(taskLeaseTable)
      .where(eq(taskLeaseTable.taskId, cardA.id));
    expect(leaseAfter).toEqual(leaseBefore);

    // A changed section makes the old packet stale.
    await setState(forest, session, { step: "Делаю B", taskId: cardB.id });
    const stale = await forest.agent(
      "/line-packet/ack",
      {
        line: lineId,
        fingerprint: packet.fingerprint,
        sections: packet.sections,
        builtAt: packet.builtAt,
      },
      session,
    );
    expect(stale.body).toMatchObject({
      status: "stale",
      changed: ["state"],
      since: packet.builtAt,
    });
  });

  it("does not mix lines of two keys with the same session label", async () => {
    const forest = await createForest();
    const session = "last-shift";
    const firstKey = await lineKeyId();
    const firstLine = `key:${firstKey}:${session}`;
    const task = await addTask(forest.project.id, "Only first line");
    if (!task) throw new Error("task");
    await forest.agent("/leases", { taskId: task.id }, session);

    const second = await auth.api.createApiKey({
      body: { userId: forest.ownerId, name: "Second line key" },
    });
    const secondLine = `key:${second.id}:${session}`;
    const first = (
      await forest.agent(
        `/line-packet?line=${encodeURIComponent(firstLine)}`,
        undefined,
        session,
      )
    ).body as Packet;
    const packetForSecond = (
      await forest.agent(
        `/line-packet?line=${encodeURIComponent(secondLine)}`,
        undefined,
        session,
      )
    ).body as Packet;
    expect(first.cards.items.map((card) => card.taskId)).toContain(task.id);
    expect(packetForSecond.cards.total).toBe(0);
    expect(packetForSecond.cards.items).toEqual([]);
  });

  it("counts a card of a project the reader cannot open but does not name it", async () => {
    const forest = await createForest();
    const session = "shift";
    const lineId = `key:${await lineKeyId()}:${session}`;
    const task = await addTask(forest.project.id, "Hidden project card");
    if (!task) throw new Error("task");
    await forest.agent("/leases", { taskId: task.id }, session);
    expect(
      (
        await setState(forest, session, {
          step: "Секретный шаг недоступной карточки",
          taskId: task.id,
        })
      ).status,
    ).toBe(200);

    const [restricted] = await db
      .insert(schema.userTable)
      .values({
        id: `user-${randomUUID()}`,
        email: `${randomUUID()}@example.com`,
        emailVerified: true,
        name: "Restricted",
        role: "member",
      })
      .returning();
    if (!restricted) throw new Error("user not created");
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: forest.workspace.id,
      userId: restricted.id,
      role: "member",
      joinedAt: new Date(),
    });
    await db.insert(schema.workspaceMemberAccessTable).values({
      workspaceId: forest.workspace.id,
      userId: restricted.id,
      projectAccess: "selected",
    });
    const restrictedKey = await auth.api.createApiKey({
      body: { userId: restricted.id, name: "Restricted key" },
    });
    const { app } = createApp();
    const res = await app.request(
      `/api/forest/${forest.workspace.id}/line-packet?line=${encodeURIComponent(lineId)}`,
      { headers: { "x-api-key": restrictedKey.key } },
    );
    expect(res.status).toBe(200);
    const packet = (await res.json()) as Packet;
    expect(packet.cards.total).toBe(1);
    expect(packet.cards.items).toEqual([]);
    expect(packet.state).toBeNull();
    expect(JSON.stringify(packet)).not.toContain("Секретный шаг");

    // A state without a card is not tied to any project and stays readable.
    expect(
      (await setState(forest, session, { step: "Без карточки" })).status,
    ).toBe(200);
    const next = await app.request(
      `/api/forest/${forest.workspace.id}/line-packet?line=${encodeURIComponent(lineId)}`,
      { headers: { "x-api-key": restrictedKey.key } },
    );
    expect(((await next.json()) as Packet).state?.step).toBe("Без карточки");
  });

  it("accepts with a foreign key without touching any lease", async () => {
    const forest = await createForest();
    const session = "last-shift";
    const lineId = `key:${await lineKeyId()}:${session}`;
    const task = await addTask(forest.project.id, "Leased card");
    if (!task) throw new Error("task");
    await forest.agent("/leases", { taskId: task.id }, session);
    const leaseBefore = await db
      .select()
      .from(taskLeaseTable)
      .where(eq(taskLeaseTable.taskId, task.id));
    const packet = (
      await forest.agent(
        `/line-packet?line=${encodeURIComponent(lineId)}`,
        undefined,
        session,
      )
    ).body as Packet;

    const other = await auth.api.createApiKey({
      body: { userId: forest.ownerId, name: "Other key" },
    });
    const { app } = createApp();
    const res = await app.request(
      `/api/forest/${forest.workspace.id}/line-packet/ack`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": other.key,
          "x-t-boards-session": "other-shift",
        },
        body: JSON.stringify({
          line: lineId,
          fingerprint: packet.fingerprint,
          sections: packet.sections,
          builtAt: packet.builtAt,
        }),
      },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok" });
    const leaseAfter = await db
      .select()
      .from(taskLeaseTable)
      .where(eq(taskLeaseTable.taskId, task.id));
    expect(leaseAfter).toEqual(leaseBefore);
  });

  it("keeps a densely filled packet within 2K tokens", async () => {
    const forest = await createForest();
    const session = "full-shift";
    const lineId = `key:${await lineKeyId()}:${session}`;
    for (let i = 0; i < 12; i += 1) {
      const task = await addTask(
        forest.project.id,
        `Очень длинное название карточки номер ${i} ${"слово ".repeat(20)}`,
      );
      if (!task) throw new Error("task");
      await db
        .update(schema.taskTable)
        .set({ number: i + 1 })
        .where(eq(schema.taskTable.id, task.id));
      await forest.agent("/leases", { taskId: task.id }, session);
    }
    const stateCard = await addTask(forest.project.id, "State");
    if (!stateCard) throw new Error("task");
    const stored = await setState(forest, session, {
      step: "Длинный шаг ".repeat(30),
      branch: "feature/very-long-branch-name-that-keeps-going",
      waiting: "Длинное ожидание ".repeat(20),
      taskId: stateCard.id,
    });
    expect(stored.status).toBe(200);
    const now = Date.now();
    for (let i = 0; i < 5; i += 1) {
      await db.insert(ownerApprovalTable).values({
        id: `approval-${i}`,
        workspaceId: forest.workspace.id,
        action: "set_priority",
        targetType: "task",
        targetId: stateCard.id,
        paramsHash: `hash-${i}`,
        reason: "Длинная причина заявки ".repeat(20),
        requestedByKind: "agent",
        requestedById: lineId,
        requestedByName: lineId,
        status: "pending",
        expiresAt: new Date(now + 60 * 60 * 1000),
        createdAt: new Date(now - i * 1000),
      });
    }
    const packet = (
      await forest.agent(
        `/line-packet?line=${encodeURIComponent(lineId)}`,
        undefined,
        session,
      )
    ).body as Packet;
    expect(packet.cards.items.length).toBeLessThanOrEqual(10);
    expect(packet.cards.items.length).toBeGreaterThan(0);
    expect(packet.cards.items.every((card) => card.key !== null)).toBe(true);
    expect(packet.cards.total).toBe(13);
    expect(packet.approvals.total).toBe(5);
    expect(packet.approvals.items).toHaveLength(5);
    expect(defaultCounter.count(JSON.stringify(packet))).toBeLessThanOrEqual(
      2000,
    );
  });
});
