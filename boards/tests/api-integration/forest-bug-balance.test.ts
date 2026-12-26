import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { signUpWithSession } from "./helpers/auth-session";
import { resetTestDatabase } from "./helpers/database";
import { createProjectFixture } from "./helpers/fixtures";
import { createForest } from "./helpers/forest";
import { addRestrictedMember, asMember } from "./helpers/forest-members";

// TB-171 (TB-23 S23-5, R-073): the product's bug limits and the Pulse signal.
// Synthetic cards only.
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
const path = (workspaceId: string) => `/forest/${workspaceId}/bug-balance`;

async function bug(
  workspaceId: string,
  projectId: string,
  fields: { createdDaysAgo: number; status?: string; closedDaysAgo?: number },
) {
  const [task] = await db
    .insert(schema.taskTable)
    .values({
      projectId,
      title: "Ошибка",
      number: null,
      status: fields.status ?? "to-do",
      createdAt: daysAgo(fields.createdDaysAgo),
      completedAt:
        fields.closedDaysAgo === undefined
          ? null
          : daysAgo(fields.closedDaysAgo),
    })
    .returning();
  if (!task) throw new Error("task not created");
  await db.insert(schema.cardMetaTable).values({
    taskId: task.id,
    workspaceId,
    kind: "bug",
    updatedBy: "test",
  });
  return task;
}

async function storedMetadata(workspaceId: string) {
  const [row] = await db
    .select({ metadata: schema.workspaceTable.metadata })
    .from(schema.workspaceTable)
    .where(eq(schema.workspaceTable.id, workspaceId));
  return row?.metadata ? JSON.parse(row.metadata) : null;
}

describe("API integration: bug balance (TB-171, R-073)", () => {
  beforeEach(resetTestDatabase);

  it("counts open, new and closed bugs and shows when a limit is reached", async () => {
    const forest = await createForest();
    const ws = forest.workspace.id;
    const p = forest.project.id;
    await bug(ws, p, { createdDaysAgo: 1 }); // open, new
    await bug(ws, p, { createdDaysAgo: 2 }); // open, new
    await bug(ws, p, { createdDaysAgo: 30 }); // open, old
    await bug(ws, p, { createdDaysAgo: 3, status: "done", closedDaysAgo: 1 }); // new, closed this week
    await bug(ws, p, { createdDaysAgo: 30, status: "done", closedDaysAgo: 20 }); // closed long ago
    await bug(ws, p, { createdDaysAgo: 1, status: "archived" }); // archived: out of every count
    await db.insert(schema.taskTable).values({
      projectId: p,
      title: "Не ошибка",
      number: null,
      status: "to-do",
    });

    const before = await forest.ownerApi("GET", path(ws));
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({
      settings: { openBugs: null, weeklyGrowth: null },
      openBugs: 3,
      newBugs: 3,
      closedBugs: 1,
      weeklyGrowth: 2,
      over: { openBugs: false, weeklyGrowth: false },
    });

    const put = await forest.ownerApi("PUT", path(ws), {
      openBugs: 3,
      weeklyGrowth: 10,
    });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({
      settings: { openBugs: 3, weeklyGrowth: 10 },
      over: { openBugs: true, weeklyGrowth: false },
    });
  });

  it("the product admin sets the limits; members, viewers and agents do not", async () => {
    const forest = await createForest();
    const ws = forest.workspace.id;
    const limits = { openBugs: 5, weeklyGrowth: null };

    expect((await forest.agentApi("PUT", path(ws), limits)).status).toBe(403);

    const member = await addRestrictedMember(ws);
    const read = await asMember(member)(path(ws));
    expect(read.status).toBe(200);
    const { app } = createApp();
    const write = await app.request(`/api${path(ws)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(limits),
    });
    expect(write.status).toBe(403); // the session mocked by asMember is the member's

    expect(
      (
        await forest.ownerApi("PUT", path(ws), {
          openBugs: 0,
          weeklyGrowth: null,
        })
      ).status,
    ).toBe(400);
    expect(
      (await forest.ownerApi("PUT", path(ws), { openBugs: 5 })).status,
    ).toBe(400);
    expect(await storedMetadata(ws)).toBeNull();
  });

  it("counts only the projects the reader may open", async () => {
    const forest = await createForest();
    const ws = forest.workspace.id;
    const { project: hidden } = await createProjectFixture({ workspaceId: ws });
    await bug(ws, forest.project.id, { createdDaysAgo: 1 });
    await bug(ws, hidden.id, { createdDaysAgo: 1 });

    const member = await addRestrictedMember(ws);
    await db.insert(schema.workspaceMemberProjectTable).values({
      workspaceId: ws,
      userId: member.id,
      projectId: forest.project.id,
    });
    const seen = await asMember(member)(path(ws));
    expect(seen.body).toMatchObject({ openBugs: 1, newBugs: 1 });
    expect((await forest.ownerApi("GET", path(ws))).body.openBugs).toBe(2);
  });

  it("an organization update does not erase the limits; other metadata keys stay", async () => {
    const { app } = createApp();
    const { cookies } = await signUpWithSession(app, {
      email: `owner-${randomUUID()}@example.com`,
      name: "Owner",
    });
    const call = (url: string, method: string, body: unknown) =>
      app.request(`/api${url}`, {
        method,
        headers: {
          "content-type": "application/json",
          cookie: cookies,
          origin: "http://localhost:5173",
        },
        body: JSON.stringify(body),
      });

    const created = await call("/auth/organization/create", "POST", {
      name: "Bug Space",
      slug: `bug-space-${randomUUID().slice(0, 8)}`,
      metadata: { theme: "dark" },
    });
    expect(created.status).toBe(200);
    const ws = ((await created.json()) as { id: string }).id;

    const put = await call(path(ws), "PUT", { openBugs: 7, weeklyGrowth: 2 });
    expect(put.status).toBe(200);
    expect(await storedMetadata(ws)).toEqual({
      theme: "dark",
      bugBalance: { openBugs: 7, weeklyGrowth: 2 },
    });

    // An old client sends the whole metadata without the key, and one sends
    // its own value for it: the stored limits stay either way.
    for (const metadata of [
      { theme: "light" },
      { theme: "light", bugBalance: { openBugs: 1000, weeklyGrowth: null } },
    ]) {
      const updated = await call("/auth/organization/update", "POST", {
        organizationId: ws,
        data: { metadata },
      });
      expect(updated.status).toBe(200);
      expect(await storedMetadata(ws)).toEqual({
        theme: "light",
        bugBalance: { openBugs: 7, weeklyGrowth: 2 },
      });
    }

    const renamed = await call("/auth/organization/update", "POST", {
      organizationId: ws,
      data: { name: "Bug Space 2" },
    });
    expect(renamed.status).toBe(200);
    expect((await storedMetadata(ws)).bugBalance).toEqual({
      openBugs: 7,
      weeklyGrowth: 2,
    });
  });
});
