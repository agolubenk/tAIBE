import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import {
  agentJournalTable,
  cardMetaTable,
  sessionWorkStateTable,
} from "../../apps/api/src/database/forest-schema";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";
import { addTask, createForest } from "./helpers/forest";

async function addMember(workspaceId: string, userId: string, role = "member") {
  await db.insert(schema.workspaceUserTable).values({
    workspaceId,
    userId,
    role,
    joinedAt: new Date(),
  });
}

async function createTargetWorkspace() {
  const [workspace] = await db
    .insert(schema.workspaceTable)
    .values({
      id: `workspace-${randomUUID()}`,
      createdAt: new Date(),
      name: "Target Workspace",
      slug: `workspace-${randomUUID()}`,
    })
    .returning();
  if (!workspace) throw new Error("workspace");
  return workspace;
}

async function projectWorkspace(projectId: string) {
  const [row] = await db
    .select({ workspaceId: schema.projectTable.workspaceId })
    .from(schema.projectTable)
    .where(eq(schema.projectTable.id, projectId));
  return row?.workspaceId;
}

async function journal(action: string, targetId: string) {
  return db
    .select({ detail: agentJournalTable.detail })
    .from(agentJournalTable)
    .where(
      and(
        eq(agentJournalTable.action, action),
        eq(agentJournalTable.targetId, targetId),
      ),
    );
}

describe("API integration: project move and key approvals (TB-327)", () => {
  beforeEach(resetTestDatabase);

  it("moves the project on «да», updates card meta and session state, and journals the requester", async () => {
    const forest = await createForest();
    const target = await createTargetWorkspace();
    await addMember(target.id, forest.ownerId, "owner");
    const task = await addTask(forest.project.id, "Card");
    await db.insert(cardMetaTable).values({
      taskId: task.id,
      workspaceId: forest.workspace.id,
      updatedBy: forest.ownerId,
    });
    await db.insert(sessionWorkStateTable).values({
      workspaceId: forest.workspace.id,
      actorId: "agent-1",
      actorName: "Agent 1",
      actorKind: "agent",
      taskId: task.id,
      step: "working",
    });

    const asked = await forest.agent(
      "/approvals",
      {
        action: "move_project",
        targetId: forest.project.id,
        targetWorkspaceId: target.id,
        reason: "move Ops panel",
      },
      "dev-1",
    );
    expect(asked.status).toBe(200);
    expect(asked.body.targetType).toBe("project");
    expect(asked.body.params.projectId).toBe(forest.project.id);
    expect(asked.body.params.targetWorkspaceId).toBe(target.id);
    expect(asked.body.params.checks).toContain("Ключ «project-");
    expect(asked.body.params.checks).toContain("Исполнители без доступа");
    expect(asked.body.params.checks).toContain("Внешние ссылки");
    expect(await projectWorkspace(forest.project.id)).toBe(forest.workspace.id);

    const decided = await forest.owner(`/approvals/${asked.body.id}/decide`, {
      decision: "approved",
    });
    expect(decided.status).toBe(200);
    expect(decided.body.status).toBe("consumed");
    expect(await projectWorkspace(forest.project.id)).toBe(target.id);

    const [meta] = await db
      .select({ workspaceId: cardMetaTable.workspaceId })
      .from(cardMetaTable)
      .where(eq(cardMetaTable.taskId, task.id));
    expect(meta?.workspaceId).toBe(target.id);
    const [state] = await db
      .select({ workspaceId: sessionWorkStateTable.workspaceId })
      .from(sessionWorkStateTable)
      .where(eq(sessionWorkStateTable.actorId, "agent-1"));
    expect(state?.workspaceId).toBe(target.id);

    const [applied] = await journal("approval.applied", forest.project.id);
    expect(applied?.detail).toContain("requested by agent:");
  });

  it("shows the owner the key conflict, cross-project links, target-less assignees and removed links", async () => {
    const forest = await createForest();
    const target = await createTargetWorkspace();
    await addMember(target.id, forest.ownerId, "owner");
    await createProjectFixture({
      workspaceId: target.id,
      name: "Incumbent",
      slug: forest.project.slug,
    });

    const { project: other } = await createProjectFixture({
      workspaceId: forest.workspace.id,
      name: "Other",
      slug: "OTH",
    });
    const [task, otherTask] = await Promise.all([
      addTask(forest.project.id, "Card"),
      addTask(other.id, "Other card"),
    ]);
    if (!task || !otherTask) throw new Error("tasks");
    await db
      .update(schema.taskTable)
      .set({ number: 5 })
      .where(eq(schema.taskTable.id, task.id));
    await db
      .update(schema.taskTable)
      .set({ number: 7 })
      .where(eq(schema.taskTable.id, otherTask.id));
    await db.insert(schema.taskRelationTable).values({
      sourceTaskId: task.id,
      targetTaskId: otherTask.id,
      relationType: "related",
    });

    const assignee = await createWorkspaceMember({
      userName: "Outside Assignee",
    });
    await addMember(forest.workspace.id, assignee.user.id);
    await db
      .update(schema.taskTable)
      .set({ userId: assignee.user.id })
      .where(eq(schema.taskTable.id, task.id));

    const [integration] = await db
      .insert(schema.integrationTable)
      .values({ projectId: other.id, type: "github", config: "{}" })
      .returning();
    if (!integration) throw new Error("integration");
    await db.insert(schema.externalLinkTable).values({
      taskId: task.id,
      integrationId: integration.id,
      resourceType: "issue",
      externalId: "owner/repo#1",
      url: "https://github.com/owner/repo/issues/1",
      title: "Foreign issue",
    });

    const asked = await forest.agent(
      "/approvals",
      {
        action: "move_project",
        targetId: forest.project.id,
        targetWorkspaceId: target.id,
        reason: "move",
      },
      "dev-1",
    );
    expect(asked.status).toBe(200);
    const checks = String(asked.body.params.checks);
    expect(checks).toContain("занят");
    expect(checks).toContain("Incumbent");
    expect(checks).toContain("OTH-7 «Other card»");
    expect(checks).toContain("Outside Assignee");
    expect(checks).toContain("Foreign issue");
  });

  it("changes the project key on «да» and refuses a conflict", async () => {
    const forest = await createForest();
    const asked = await forest.agent(
      "/approvals",
      {
        action: "set_project_key",
        targetId: forest.project.id,
        newKey: "NEW",
        reason: "key for the move",
      },
      "dev-1",
    );
    expect(asked.status).toBe(200);
    expect(asked.body.targetType).toBe("project");
    expect(asked.body.params.checks).toContain("свободен");

    const decided = await forest.owner(`/approvals/${asked.body.id}/decide`, {
      decision: "approved",
    });
    expect(decided.body.status).toBe("consumed");
    const [renamed] = await db
      .select({ slug: schema.projectTable.slug })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, forest.project.id));
    expect(renamed?.slug).toBe("NEW");

    await createProjectFixture({
      workspaceId: forest.workspace.id,
      name: "Taken",
      slug: "TAKEN",
    });
    const conflict = await forest.agent(
      "/approvals",
      {
        action: "set_project_key",
        targetId: forest.project.id,
        newKey: "taken",
        reason: "conflict",
      },
      "dev-1",
    );
    expect(conflict.status).toBe(200);
    expect(String(conflict.body.params.checks)).toContain("занят");

    const failed = await forest.owner(`/approvals/${conflict.body.id}/decide`, {
      decision: "approved",
    });
    expect(failed.body.status).toBe("failed");
    expect(String(failed.body.failReason)).toContain("409");
    const [still] = await db
      .select({ slug: schema.projectTable.slug })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, forest.project.id));
    expect(still?.slug).toBe("NEW");
  });

  it("refuses a project from another workspace", async () => {
    const forest = await createForest();
    const { project: foreign } = await createProjectFixture({
      workspaceId: (await createWorkspaceMember()).workspace.id,
    });
    const asked = await forest.agent(
      "/approvals",
      {
        action: "set_project_key",
        targetId: foreign.id,
        newKey: "NOPE",
        reason: "not mine",
      },
      "dev-1",
    );
    expect(asked.status).toBe(404);
  });

  it("answers an agent's write with the approvalId: pending 409, applied 200, another key refused", async () => {
    const forest = await createForest();
    const asked = await forest.agent(
      "/approvals",
      {
        action: "set_project_key",
        targetId: forest.project.id,
        newKey: "NEWK",
        reason: "key for the move",
      },
      "dev-1",
    );
    expect(asked.status).toBe(200);
    const project = forest.project as {
      name: string;
      icon: string;
      slug: string;
    };
    const body = {
      name: project.name,
      icon: project.icon,
      slug: "NEWK",
      description: "",
      isPublic: false,
    };
    const header = { "x-t-boards-approval": String(asked.body.id) };

    const pending = await forest.agentApi(
      "PUT",
      `/project/${forest.project.id}`,
      body,
      header,
      "dev-1",
    );
    expect(pending.status).toBe(409);
    expect(pending.body.reason).toBe("approval_pending");

    const decided = await forest.owner(`/approvals/${asked.body.id}/decide`, {
      decision: "approved",
    });
    expect(decided.body.status).toBe("consumed");

    const applied = await forest.agentApi(
      "PUT",
      `/project/${forest.project.id}`,
      body,
      header,
      "dev-1",
    );
    expect(applied.status).toBe(200);
    expect(applied.body.alreadyApplied).toBe(true);

    const mismatch = await forest.agentApi(
      "PUT",
      `/project/${forest.project.id}`,
      { ...body, slug: "OTHER" },
      header,
      "dev-1",
    );
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.reason).toBe("approval_mismatch");
  });

  it("tells the agent its move was already applied after the project left the workspace", async () => {
    const forest = await createForest();
    const target = await createTargetWorkspace();
    await addMember(target.id, forest.ownerId, "owner");
    const asked = await forest.agent(
      "/approvals",
      {
        action: "move_project",
        targetId: forest.project.id,
        targetWorkspaceId: target.id,
        reason: "move",
      },
      "dev-1",
    );
    expect(asked.status).toBe(200);
    const decided = await forest.owner(`/approvals/${asked.body.id}/decide`, {
      decision: "approved",
    });
    expect(decided.body.status).toBe("consumed");

    const applied = await forest.agentApi(
      "PUT",
      `/project/${forest.project.id}/move`,
      { workspaceId: target.id },
      { "x-t-boards-approval": String(asked.body.id) },
      "dev-1",
    );
    expect(applied.status).toBe(200);
    expect(applied.body.alreadyApplied).toBe(true);
    expect(await projectWorkspace(forest.project.id)).toBe(target.id);
  });
});
