import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { auth } from "../../apps/api/src/auth";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

// Assignment notifications run in the background and can otherwise race the
// next test's TRUNCATE.
vi.mock(
  "../../apps/api/src/notification/controllers/create-notification",
  () => ({
    default: vi.fn(async () => null),
  }),
);

type Issued = { agent: { id: string }; key: string };

async function call(
  method: string,
  path: string,
  key: string | null,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const { app } = createApp();
  const response = await app.request(`/api${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(key ? { "x-api-key": key } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function createKey(
  userId: string,
  permissions?: Record<string, string[]>,
) {
  const { key } = await auth.api.createApiKey({
    body: {
      userId,
      name: "Owner key",
      ...(permissions ? { permissions } : {}),
    },
  });
  return key;
}

async function issueAgent(ownerKey: string, session = "tb273") {
  const response = await call("POST", "/agent-identity/session", ownerKey, {
    harness: "claude-code",
    session,
  });
  expect(response.status).toBe(200);
  return response.body as Issued;
}

async function addWorkspaceFor(userId: string, role = "owner") {
  const [workspace] = await db
    .insert(schema.workspaceTable)
    .values({
      id: `workspace-${randomUUID()}`,
      createdAt: new Date(),
      name: "Second product",
      slug: `workspace-${randomUUID()}`,
    })
    .returning();
  if (!workspace) throw new Error("workspace not created");
  await db.insert(schema.workspaceUserTable).values({
    workspaceId: workspace.id,
    userId,
    role,
    joinedAt: new Date(),
  });
  return workspace;
}

async function seedTask(projectId: string, columnId: string, number = 1) {
  const [task] = await db
    .insert(schema.taskTable)
    .values({
      projectId,
      title: "Assignable task",
      description: "",
      priority: "medium",
      status: "to-do",
      columnId,
      number,
      position: number,
    })
    .returning();
  return task;
}

async function fixture() {
  const { user, workspace } = await createWorkspaceMember({
    role: "owner",
    userName: "Lavaeon Owner",
  });
  const other = await addWorkspaceFor(user.id, "owner");
  const { project: project1, columns: columns1 } = await createProjectFixture({
    workspaceId: workspace.id,
    slug: "lavaeon",
  });
  const { project: project2, columns: columns2 } = await createProjectFixture({
    workspaceId: other.id,
    slug: "other",
  });
  const task1 = await seedTask(project1.id, columns1.todo.id);
  const task1b = await seedTask(project1.id, columns1.todo.id, 2);
  const task1c = await seedTask(project1.id, columns1.todo.id, 3);
  const task2 = await seedTask(project2.id, columns2.todo.id);
  const agent = await issueAgent(await createKey(user.id));
  return { user, workspace, other, task1, task1b, task1c, task2, agent };
}

function grantAs(
  user: typeof schema.userTable.$inferSelect,
  workspaceId: string,
  agentId: string,
  permission = "task:assign",
) {
  const spy = mockAuthenticatedSession(user);
  return call("PUT", `/workspace/${workspaceId}/agent-grants`, null, {
    agentId,
    permission,
  }).finally(() => spy.mockRestore());
}

async function lease(key: string, workspaceId: string, taskId: string) {
  const leased = await call("POST", `/forest/${workspaceId}/leases`, key, {
    taskId,
  });
  expect(leased.status).toBe(200);
  return { "x-t-boards-fence": String(leased.body.fencingToken) };
}

async function assign(
  key: string,
  workspaceId: string,
  taskId: string,
  userId: string | null,
) {
  const fence = await lease(key, workspaceId, taskId);
  return call("PUT", `/task/assignee/${taskId}`, key, { userId }, fence);
}

describe("API integration: agent task:assign grant in one workspace (TB-273)", () => {
  beforeEach(resetTestDatabase);
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lets the granted agent assign in its workspace only", async () => {
    const { user, workspace, other, task1, task2, agent } = await fixture();

    const grant = await grantAs(user, workspace.id, agent.agent.id);
    expect(grant.status).toBe(200);
    expect(grant.body).toMatchObject({
      agentId: agent.agent.id,
      permission: "task:assign",
    });

    const assigned = await assign(agent.key, workspace.id, task1.id, user.id);
    expect(assigned.status).toBe(200);
    const persisted = await db.query.taskTable.findFirst({
      where: eq(schema.taskTable.id, task1.id),
    });
    expect(persisted?.userId).toBe(user.id);

    const elsewhere = await assign(agent.key, other.id, task2.id, user.id);
    expect(elsewhere.status).toBe(403);
    expect(elsewhere.body?.code).toBe("MISSING_PERMISSION");

    const capabilities = await call(
      "GET",
      `/workspace/${workspace.id}/capabilities`,
      agent.key,
    );
    expect(capabilities.status).toBe(200);
    expect(capabilities.body.assignTasks).toBe(true);

    const capabilitiesElsewhere = await call(
      "GET",
      `/workspace/${other.id}/capabilities`,
      agent.key,
    );
    expect(capabilitiesElsewhere.status).toBe(200);
    expect(capabilitiesElsewhere.body.assignTasks).toBe(false);
  });

  it("leaves the member role and ungranted agents without assign", async () => {
    const { user, workspace, task1, task1b, agent } = await fixture();

    const member = await createWorkspaceMember({ role: "member" });
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: workspace.id,
      userId: member.user.id,
      role: "member",
      joinedAt: new Date(),
    });
    const memberSpy = mockAuthenticatedSession(member.user);
    const memberAssign = await call("PUT", `/task/assignee/${task1.id}`, null, {
      userId: user.id,
    });
    memberSpy.mockRestore();
    expect(memberAssign.status).toBe(403);

    const otherAgent = await issueAgent(
      await createKey(member.user.id),
      "tb273-member",
    );
    const ungranted = await assign(
      otherAgent.key,
      workspace.id,
      task1b.id,
      user.id,
    );
    expect(ungranted.status).toBe(403);
    expect(ungranted.body?.code).toBe("MISSING_PERMISSION");

    expect((await grantAs(user, workspace.id, agent.agent.id)).status).toBe(
      200,
    );
    const assigned = await assign(agent.key, workspace.id, task1.id, user.id);
    expect(assigned.status).toBe(200);
  });

  it("keeps the agent within its owner's rights (R-010)", async () => {
    const { user, workspace, task1 } = await fixture();

    const member = await createWorkspaceMember({ role: "member" });
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: workspace.id,
      userId: member.user.id,
      role: "member",
      joinedAt: new Date(),
    });
    const memberAgent = await issueAgent(
      await createKey(member.user.id),
      "tb273-shallow",
    );

    const refusedGrant = await grantAs(
      user,
      workspace.id,
      memberAgent.agent.id,
    );
    expect(refusedGrant.status).toBe(403);
    expect(refusedGrant.body?.code).toBe("AGENT_OWNER_CANNOT");

    const ownerAgent = await issueAgent(
      await createKey(user.id),
      "tb273-demoted",
    );
    expect(
      (await grantAs(user, workspace.id, ownerAgent.agent.id)).status,
    ).toBe(200);

    await db
      .update(schema.workspaceUserTable)
      .set({ role: "member" })
      .where(eq(schema.workspaceUserTable.userId, user.id));
    const afterDemotion = await assign(
      ownerAgent.key,
      workspace.id,
      task1.id,
      member.user.id,
    );
    expect(afterDemotion.status).toBe(403);
  });

  it("lets only a signed-in person with task:assign manage grants", async () => {
    const { user, workspace, agent } = await fixture();

    const granted = await grantAs(user, workspace.id, agent.agent.id);
    expect(granted.status).toBe(200);

    const byAgent = await call(
      "PUT",
      `/workspace/${workspace.id}/agent-grants`,
      agent.key,
      { agentId: agent.agent.id, permission: "task:assign" },
    );
    expect(byAgent.status).toBe(403);
    expect(byAgent.body?.code).toBe("SESSION_REQUIRED");

    const listed = await call(
      "GET",
      `/workspace/${workspace.id}/agent-grants`,
      agent.key,
    );
    expect(listed.status).toBe(403);

    const spy = mockAuthenticatedSession(user);
    const list = await call(
      "GET",
      `/workspace/${workspace.id}/agent-grants`,
      null,
    );
    spy.mockRestore();
    expect(list.status).toBe(200);
    expect(list.body).toEqual([
      expect.objectContaining({
        agentId: agent.agent.id,
        permission: "task:assign",
      }),
    ]);

    const badPermission = await grantAs(
      user,
      workspace.id,
      agent.agent.id,
      "task:delete",
    );
    expect(badPermission.status).toBe(400);

    const unknownAgent = await grantAs(
      user,
      workspace.id,
      `user-${randomUUID()}`,
    );
    expect(unknownAgent.status).toBe(404);
  });

  it("revokes the grant and respects the API key scope", async () => {
    const { user, workspace, task1, task1c, agent } = await fixture();
    expect((await grantAs(user, workspace.id, agent.agent.id)).status).toBe(
      200,
    );

    const spy = mockAuthenticatedSession(user);
    const revoked = await call(
      "DELETE",
      `/workspace/${workspace.id}/agent-grants/${agent.agent.id}/task:assign`,
      null,
    );
    spy.mockRestore();
    expect(revoked.status).toBe(200);
    expect(revoked.body).toMatchObject({ revoked: true });

    const afterRevoke = await assign(
      agent.key,
      workspace.id,
      task1.id,
      user.id,
    );
    expect(afterRevoke.status).toBe(403);

    expect((await grantAs(user, workspace.id, agent.agent.id)).status).toBe(
      200,
    );
    const narrowedKey = await createKey(user.id, { task: ["read", "update"] });
    const narrowedAgent = await issueAgent(narrowedKey, "tb273-narrow");
    expect(
      (await grantAs(user, workspace.id, narrowedAgent.agent.id)).status,
    ).toBe(200);
    const scoped = await assign(
      narrowedAgent.key,
      workspace.id,
      task1c.id,
      user.id,
    );
    expect(scoped.status).toBe(403);
  });
});
