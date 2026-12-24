import { beforeEach, describe, expect, it } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { readErrorBody } from "./helpers/error-body";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

beforeEach(resetTestDatabase);

async function fixture() {
  const member = await createWorkspaceMember();
  const { project } = await createProjectFixture({
    workspaceId: member.workspace.id,
  });
  await db.insert(schema.taskTable).values([
    {
      projectId: project.id,
      title: "Earlier",
      status: "to-do",
      priority: "low",
      position: 1,
      number: 1,
      dueDate: new Date("2026-05-01T00:00:00.000Z"),
    },
    {
      projectId: project.id,
      title: "Later",
      status: "to-do",
      priority: "low",
      position: 2,
      number: 2,
      dueDate: new Date("2026-06-01T00:00:00.000Z"),
    },
  ]);
  mockAuthenticatedSession(member.user);
  const { app } = createApp();
  return { project, app };
}

function titles(board: {
  columns: { tasks: { title: string }[] }[];
  archivedTasks: { title: string }[];
  plannedTasks: { title: string }[];
}) {
  return [
    ...board.columns.flatMap((column) => column.tasks),
    ...board.archivedTasks,
    ...board.plannedTasks,
  ]
    .map((task) => task.title)
    .sort();
}

describe("API integration: task list due filters", () => {
  it("rejects a malformed dueBefore or dueAfter with 400", async () => {
    const { project, app } = await fixture();
    for (const query of ["dueBefore=abc", "dueAfter=abc"]) {
      const response = await app.request(
        `/api/task/tasks/${project.id}?${query}`,
      );
      expect(response.status).toBe(400);
      const body = await readErrorBody(response);
      expect(body.message).toBeTruthy();
    }
  });

  it("filters by ISO dueBefore and dueAfter", async () => {
    const { project, app } = await fixture();
    const before = await app.request(
      `/api/task/tasks/${project.id}?dueBefore=${encodeURIComponent("2026-05-15T00:00:00.000Z")}`,
    );
    expect(before.status).toBe(200);
    expect(titles((await before.json()).data)).toEqual(["Earlier"]);

    const after = await app.request(
      `/api/task/tasks/${project.id}?dueAfter=${encodeURIComponent("2026-05-15T00:00:00.000Z")}`,
    );
    expect(after.status).toBe(200);
    expect(titles((await after.json()).data)).toEqual(["Later"]);
  });
});
