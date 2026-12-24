import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { eq, inArray } from "drizzle-orm";
import db, { schema } from "../../apps/api/src/database";
import * as forestSchema from "../../apps/api/src/database/forest-schema";
import { acquireLease } from "../../apps/api/src/forest/lease/acquire-lease";
import updateTaskStatus from "../../apps/api/src/task/controllers/update-task-status";
import importTasks from "../../apps/api/src/task/controllers/import-tasks";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

vi.mock("../../apps/api/src/events", () => ({
  publishEvent: vi.fn(async () => undefined),
}));

beforeEach(async () => {
  await resetTestDatabase();
  vi.clearAllMocks();
});

async function setWip(
  workspaceId: string,
  wip: { limit?: number; mode?: "normal" | "strict" },
) {
  await db.insert(schema.workspacePipelineSettingTable).values({
    workspaceId,
    value: JSON.stringify({
      automation: true,
      toggles: {},
      wip: { limit: 5, mode: "normal", ...wip },
    }),
  });
}

const agent = (id: string) => ({
  kind: "agent" as const,
  id: `agent:${id}`,
  name: `agent ${id}`,
  userId: id,
});

describe("WIP limit of the product (TB-268)", () => {
  it("refuses a card entering «в работе» when the limit is reached and allows work on cards already there", async () => {
    const { user, workspace } = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    await setWip(workspace.id, { limit: 1 });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "In progress",
        status: "in-progress",
        number: 1,
      })
      .returning();
    if (!task) throw new Error("no task");
    const [next] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Next",
        status: "to-do",
        number: 2,
      })
      .returning();
    if (!next) throw new Error("no task");

    await expect(
      updateTaskStatus({
        id: next.id,
        status: "in-progress",
        currentUserId: user.id,
      }),
    ).rejects.toThrow(/wip_limit:.*1 of 1.*#1/);

    // A lease on a card outside «в работе» is refused too.
    await expect(
      acquireLease({ taskId: next.id, actor: agent(user.id) }),
    ).rejects.toThrow(/wip_limit:/);

    // Extending the lease of a card in progress is not checked.
    const first = await acquireLease({
      taskId: task.id,
      actor: agent("holder"),
    });
    const extended = await acquireLease({
      taskId: task.id,
      actor: agent("holder"),
    });
    expect(extended.fencingToken).toBe(first.fencingToken);
  });

  it("strict mode allows only one card even when the workspace limit is higher", async () => {
    const { user, workspace } = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    await setWip(workspace.id, { limit: 5, mode: "strict" });
    await db.insert(schema.taskTable).values({
      projectId: project.id,
      title: "In progress",
      status: "in-progress",
      number: 1,
    });
    const [next] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Next",
        status: "to-do",
        number: 2,
      })
      .returning();
    if (!next) throw new Error("no task");
    await expect(
      updateTaskStatus({
        id: next.id,
        status: "in-progress",
        currentUserId: user.id,
      }),
    ).rejects.toThrow(/strict/);
  });

  it("raises the priority of the tree and the sector to the taken card, only upwards, and journals it", async () => {
    const { user, workspace } = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    await setWip(workspace.id, { limit: 5 });
    const [root] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Root",
        status: "to-do",
        priority: "high",
        number: 1,
      })
      .returning();
    const [child] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Child",
        status: "to-do",
        priority: "low",
        number: 2,
      })
      .returning();
    const [neighbourRoot] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Neighbour root",
        status: "to-do",
        priority: "medium",
        number: 3,
      })
      .returning();
    const [neighbourChild] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Neighbour child",
        status: "to-do",
        priority: "urgent",
        number: 4,
      })
      .returning();
    if (!root || !child || !neighbourRoot || !neighbourChild)
      throw new Error("no tasks");
    await db.insert(schema.taskRelationTable).values([
      {
        sourceTaskId: root.id,
        targetTaskId: child.id,
        relationType: "subtask",
      },
      {
        sourceTaskId: neighbourRoot.id,
        targetTaskId: neighbourChild.id,
        relationType: "subtask",
      },
      {
        sourceTaskId: root.id,
        targetTaskId: neighbourRoot.id,
        relationType: "related",
      },
    ]);
    const [sector] = await db
      .insert(forestSchema.sectorTable)
      .values({
        workspaceId: workspace.id,
        name: "Sector",
        detectedBy: "test",
        signature: `sig-${Date.now()}`,
      })
      .returning();
    if (!sector) throw new Error("no sector");
    await db.insert(forestSchema.sectorTreeTable).values([
      { sectorId: sector.id, taskId: root.id },
      { sectorId: sector.id, taskId: neighbourRoot.id },
    ]);

    await updateTaskStatus({
      id: root.id,
      status: "in-progress",
      currentUserId: user.id,
    });

    const tasks = await db
      .select()
      .from(schema.taskTable)
      .where(
        inArray(schema.taskTable.id, [
          root.id,
          child.id,
          neighbourRoot.id,
          neighbourChild.id,
        ]),
      );
    const after = new Map(tasks.map((task) => [task.id, task.priority]));
    expect(after.get(root.id)).toBe("high");
    expect(after.get(child.id)).toBe("high");
    expect(after.get(neighbourRoot.id)).toBe("high");
    // urgent is already higher: it never goes down.
    expect(after.get(neighbourChild.id)).toBe("urgent");

    const journal = await db
      .select()
      .from(forestSchema.agentJournalTable)
      .where(eq(forestSchema.agentJournalTable.action, "wip.raise_priority"));
    expect(journal.map((row) => row.targetId).sort()).toEqual(
      [child.id, neighbourRoot.id].sort(),
    );
  });
});

describe("WIP limit on import (TB-268)", () => {
  it("refuses only the in-progress rows at the limit and imports the rest", async () => {
    const { user, workspace } = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    await setWip(workspace.id, { limit: 1 });
    await db.insert(schema.taskTable).values({
      projectId: project.id,
      title: "Already in progress",
      status: "in-progress",
      number: 5,
    });
    const outcome = await importTasks(
      project.id,
      [
        { title: "Blocked by WIP", status: "in-progress" },
        { title: "Open row", status: "to-do" },
      ],
      user.id,
    );
    expect(outcome.results.successful).toBe(1);
    expect(outcome.results.failed).toBe(1);
    const failed = outcome.results.tasks.find((row) => !row.success);
    expect(failed && "error" in failed ? failed.error : "").toMatch(
      /wip_limit:/,
    );
    const imported = outcome.results.tasks.find((row) => row.success);
    expect(imported && "task" in imported ? imported.task.status : "").toBe(
      "to-do",
    );
  });
});
