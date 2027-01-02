import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { auth } from "../../apps/api/src/auth";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";
import { restrictToProjects } from "./helpers/project-access/restrict-to-projects";

type WorkspaceColumnsBody = {
  projects: {
    id: string;
    slug: string;
    name: string;
    columns: { slug: string; name: string; isFinal: boolean }[];
  }[];
};

describe("API integration: workspace columns for the Nerve (IDEA-38)", () => {
  beforeEach(resetTestDatabase);

  it("groups every live project's columns and reports finality", async () => {
    const member = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
      slug: "IDEA",
    });
    await db
      .update(schema.columnTable)
      .set({ isFinal: false })
      .where(eq(schema.columnTable.projectId, project.id));
    const archived = await createProjectFixture({
      workspaceId: member.workspace.id,
      slug: "OLD",
    });
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, archived.project.id));

    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const response = await app.request(
      `/api/column/workspace/${member.workspace.id}`,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as WorkspaceColumnsBody;
    expect(body.projects).toHaveLength(1);
    expect(body.projects[0]?.slug).toBe("IDEA");
    expect(body.projects[0]?.columns.every((c) => c.isFinal === false)).toBe(
      true,
    );
    expect(body.projects[0]?.columns.map((c) => c.slug)).toContain("done");
  });

  it("lists only the projects a restricted member can open", async () => {
    const member = await createWorkspaceMember();
    const { project: visible } = await createProjectFixture({
      workspaceId: member.workspace.id,
      slug: "BETA",
    });
    await createProjectFixture({
      workspaceId: member.workspace.id,
      slug: "SECRET",
    });
    await restrictToProjects(member.workspace.id, member.user.id, [visible.id]);

    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const response = await app.request(
      `/api/column/workspace/${member.workspace.id}`,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as WorkspaceColumnsBody;
    expect(body.projects.map((project) => project.slug)).toEqual(["BETA"]);
  });

  it("is readable with a workspace API key and closed to another workspace", async () => {
    const member = await createWorkspaceMember();
    await createProjectFixture({
      workspaceId: member.workspace.id,
      slug: "IDEA",
    });
    const { key } = await auth.api.createApiKey({
      body: { userId: member.user.id, name: "Nerve columns" },
    });
    const other = await createWorkspaceMember();

    const { app } = createApp();
    const allowed = await app.request(
      `/api/column/workspace/${member.workspace.id}`,
      { headers: { "x-api-key": key } },
    );
    expect(allowed.status).toBe(200);

    mockAuthenticatedSession(other.user);
    const refused = await app.request(
      `/api/column/workspace/${member.workspace.id}`,
    );
    expect(refused.status).toBe(404);
  });
});
