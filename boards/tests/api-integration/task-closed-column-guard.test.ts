import { HTTPException } from "hono/http-exception";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import moveTask from "../../apps/api/src/task/controllers/move-task";
import updateTask from "../../apps/api/src/task/controllers/update-task";
import { updateTaskStatus } from "../../apps/api/src/plugins/github/services/task-service";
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

async function addClosedColumn(projectId: string) {
  await db.insert(schema.columnTable).values({
    projectId,
    name: "Брёвна",
    slug: "closed",
    position: 99,
    isFinal: true,
  });
}

let nextNumber = 1000;

async function createTask(projectId: string, status: string) {
  const [task] = await db
    .insert(schema.taskTable)
    .values({
      projectId,
      number: nextNumber++,
      title: `task-${status}`,
      status,
      priority: "low",
      position: 0,
    })
    .returning();
  return task;
}

async function rejectionStatus(action: () => Promise<unknown>) {
  const error = await action().catch((caught: unknown) => caught);
  return error instanceof HTTPException ? error.status : null;
}

it("refuses a full update into closed from anything but done", async () => {
  const { user, workspace } = await createWorkspaceMember();
  const { project } = await createProjectFixture({ workspaceId: workspace.id });
  await addClosedColumn(project.id);
  const task = await createTask(project.id, "to-do");

  const status = await rejectionStatus(() =>
    updateTask(
      task.id,
      task.title,
      "closed",
      undefined,
      undefined,
      project.id,
      undefined,
      "low",
      task.position,
      user.id,
      user.id,
    ),
  );

  expect(status).toBe(409);
  const stored = await db.query.taskTable.findFirst({
    where: (table, { eq }) => eq(table.id, task.id),
  });
  expect(stored?.status).toBe("to-do");
});

it("lets a done card close and keeps a closed card closed on full update", async () => {
  const { user, workspace } = await createWorkspaceMember();
  const { project } = await createProjectFixture({ workspaceId: workspace.id });
  await addClosedColumn(project.id);
  const task = await createTask(project.id, "done");

  const closed = await updateTask(
    task.id,
    task.title,
    "closed",
    undefined,
    undefined,
    project.id,
    undefined,
    "low",
    task.position,
    user.id,
    user.id,
  );
  expect(closed.status).toBe("closed");

  const status = await rejectionStatus(() =>
    updateTask(
      task.id,
      task.title,
      "done",
      undefined,
      undefined,
      project.id,
      undefined,
      "low",
      task.position,
      user.id,
      user.id,
    ),
  );
  expect(status).toBe(409);
});

it("refuses moving a card into or out of closed", async () => {
  const { user, workspace } = await createWorkspaceMember();
  const { project } = await createProjectFixture({ workspaceId: workspace.id });
  await addClosedColumn(project.id);
  const destination = await createProjectFixture({
    workspaceId: workspace.id,
  });
  const destinationClosed = await createProjectFixture({
    workspaceId: workspace.id,
  });
  await addClosedColumn(destinationClosed.project.id);

  const open = await createTask(project.id, "to-do");
  const intoClosed = await rejectionStatus(() =>
    moveTask({
      taskId: open.id,
      destinationProjectId: destinationClosed.project.id,
      destinationStatus: "closed",
      currentUserId: user.id,
    }),
  );
  expect(intoClosed).toBe(409);

  const closedTask = await createTask(project.id, "closed");
  const outOfClosed = await rejectionStatus(() =>
    moveTask({
      taskId: closedTask.id,
      destinationProjectId: destination.project.id,
      destinationStatus: "to-do",
      currentUserId: user.id,
    }),
  );
  expect(outOfClosed).toBe(409);
});

const statusOf = async (taskId: string) =>
  (
    await db.query.taskTable.findFirst({
      where: (table, { eq }) => eq(table.id, taskId),
    })
  )?.status;

it("keeps a closed card closed when a webhook syncs another status", async () => {
  const { workspace } = await createWorkspaceMember();
  const { project } = await createProjectFixture({ workspaceId: workspace.id });
  const task = await createTask(project.id, "closed");

  expect(await updateTaskStatus(task.id, "in-progress")).toEqual({
    applied: false,
  });
  expect(await statusOf(task.id)).toBe("closed");
});

it("refuses a webhook sync into closed from anything but done", async () => {
  const { workspace } = await createWorkspaceMember();
  const { project } = await createProjectFixture({ workspaceId: workspace.id });
  const open = await createTask(project.id, "to-do");

  expect(await updateTaskStatus(open.id, "closed")).toEqual({
    applied: false,
  });
  expect(await statusOf(open.id)).toBe("to-do");

  const done = await createTask(project.id, "done");
  expect((await updateTaskStatus(done.id, "closed")).applied).toBe(true);
  expect(await statusOf(done.id)).toBe("closed");
});
