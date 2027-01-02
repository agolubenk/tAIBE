import { beforeEach, describe, expect, it } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

type SearchBody = {
  results: { type: string; title: string }[];
};

describe("API integration: search by activity type", () => {
  beforeEach(resetTestDatabase);

  it("returns comments only for comments and keeps them out of activities", async () => {
    const member = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        number: 1,
        title: "Needle task",
        status: "to-do",
        priority: "low",
        position: 0,
      })
      .returning();
    await db.insert(schema.activityTable).values([
      {
        taskId: task.id,
        type: "comment",
        userId: member.user.id,
        content: "needle comment",
        eventData: {},
      },
      {
        taskId: task.id,
        type: "status_changed",
        userId: member.user.id,
        content: "needle status",
        eventData: {},
      },
    ]);

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const activities = await app.request(
      `/api/search?q=needle&workspaceId=${member.workspace.id}&type=activities`,
    );
    expect(activities.status).toBe(200);
    const activityBody = (await activities.json()) as SearchBody;
    expect(activityBody.results.map((result) => result.type)).toEqual([
      "activity",
    ]);

    const comments = await app.request(
      `/api/search?q=needle&workspaceId=${member.workspace.id}&type=comments`,
    );
    expect(comments.status).toBe(200);
    const commentBody = (await comments.json()) as SearchBody;
    expect(commentBody.results.map((result) => result.type)).toEqual([
      "comment",
    ]);
  });
});
