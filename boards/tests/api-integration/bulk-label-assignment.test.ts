import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import bulkUpdateTasks from "../../apps/api/src/task/controllers/bulk-update-tasks";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

const publish = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../apps/api/src/events", () => ({ publishEvent: publish }));

beforeEach(async () => {
  await resetTestDatabase();
  vi.clearAllMocks();
});

async function seed() {
  const { user, workspace } = await createWorkspaceMember();
  const { project } = await createProjectFixture({
    workspaceId: workspace.id,
  });
  const tasks = await db
    .insert(schema.taskTable)
    .values([
      { projectId: project.id, title: "One", number: 1 },
      { projectId: project.id, title: "Two", number: 2 },
    ])
    .returning();
  const [label] = await db
    .insert(schema.labelTable)
    .values({
      name: "bug",
      color: "#ef4444",
      workspaceId: workspace.id,
      taskId: null,
    })
    .returning();
  return { user, workspace, project, tasks, label };
}

describe("bulk add label", () => {
  it("rejects a label that is being deleted with 409 and creates no copies", async () => {
    const { user, workspace, tasks, label } = await seed();
    await db
      .update(schema.labelTable)
      .set({ deletionStartedAt: new Date() })
      .where(eq(schema.labelTable.id, label.id));

    await expect(
      bulkUpdateTasks({
        taskIds: tasks.map((task) => task.id),
        operation: "addLabel",
        value: label.id,
        userId: user.id,
      }),
    ).rejects.toMatchObject({ status: 409 });

    const copies = await db
      .select({ id: schema.labelTable.id })
      .from(schema.labelTable)
      .where(
        and(
          eq(schema.labelTable.workspaceId, workspace.id),
          eq(schema.labelTable.name, label.name),
        ),
      );
    expect(copies).toHaveLength(1);
    expect(publish).not.toHaveBeenCalled();
  });

  it("counts and announces only newly inserted label copies", async () => {
    const { user, tasks, label } = await seed();
    await db.insert(schema.labelTable).values({
      name: label.name,
      color: label.color,
      workspaceId: label.workspaceId,
      taskId: tasks[0].id,
    });

    const result = await bulkUpdateTasks({
      taskIds: tasks.map((task) => task.id),
      operation: "addLabel",
      value: label.id,
      userId: user.id,
    });

    expect(result.updatedCount).toBe(1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(
      "task.label_assigned",
      expect.objectContaining({
        taskId: tasks[1].id,
        type: "label_assigned",
      }),
    );
  });
});
