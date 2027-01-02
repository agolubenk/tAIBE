import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

beforeEach(resetTestDatabase);

async function fixture(permissions: Record<string, string[]>) {
  const member = await createWorkspaceMember({ role: "limited" });
  const { project } = await createProjectFixture({
    workspaceId: member.workspace.id,
  });
  await db.insert(schema.workspaceRoleTable).values({
    workspaceId: member.workspace.id,
    role: "limited",
    permission: JSON.stringify(permissions),
  });
  mockAuthenticatedSession(member.user);
  const { app } = createApp();
  const send = (body: Record<string, unknown>) =>
    app.request(`/api/project/${project.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const put = (body: Record<string, unknown>) =>
    send({
      name: project.name,
      icon: project.icon ?? "Layout",
      slug: project.slug,
      description: project.description ?? "",
      ...body,
    });
  const row = async () =>
    (
      await db
        .select()
        .from(schema.projectTable)
        .where(eq(schema.projectTable.id, project.id))
    )[0];
  const stored = async () => (await row())?.isPublic;
  return { put, send, row, stored, project };
}

describe("project visibility authorization", () => {
  it("refuses to publish a private project without project:share", async () => {
    const { put, stored } = await fixture({ project: ["read", "update"] });
    const response = await put({ isPublic: true });
    expect(response.status).toBe(403);
    expect(await stored()).toBe(false);
  });

  it("allows an unrelated edit without project:share", async () => {
    const { put, stored } = await fixture({ project: ["read", "update"] });
    const response = await put({ name: "Renamed", isPublic: false });
    expect(response.status).toBe(200);
    expect(await stored()).toBe(false);
  });

  it("allows publishing with project:share", async () => {
    const { put, stored } = await fixture({
      project: ["read", "update", "share"],
    });
    expect((await put({ isPublic: true })).status).toBe(200);
    expect(await stored()).toBe(true);
  });

  it("refuses to unpublish a public project without project:share", async () => {
    const { put, stored, project } = await fixture({
      project: ["read", "update"],
    });
    await db
      .update(schema.projectTable)
      .set({ isPublic: true })
      .where(eq(schema.projectTable.id, project.id));
    expect((await put({ isPublic: false })).status).toBe(403);
    expect(await stored()).toBe(true);
  });

  // TB-368: a settings save must not touch the visibility.
  const sharePermissions = { project: ["read", "update", "share"] };
  const setProject = (
    id: string,
    values: Partial<typeof schema.projectTable.$inferInsert>,
  ) =>
    db
      .update(schema.projectTable)
      .set(values)
      .where(eq(schema.projectTable.id, id));

  it("keeps the stored visibility when isPublic is absent", async () => {
    const { put, stored, project } = await fixture({
      project: ["read", "update"],
    });
    expect((await put({ name: "Renamed" })).status).toBe(200);
    expect(await stored()).toBe(false);

    await setProject(project.id, { isPublic: true });
    expect((await put({ name: "Renamed again" })).status).toBe(200);
    expect(await stored()).toBe(true);
  });

  it("changes only the visibility when the body has only isPublic", async () => {
    const { send, row, project } = await fixture(sharePermissions);
    await setProject(project.id, { name: "Fresh", description: "Text" });

    for (const isPublic of [true, false]) {
      expect((await send({ isPublic })).status).toBe(200);
      expect(await row()).toMatchObject({
        name: "Fresh",
        slug: project.slug,
        icon: project.icon,
        description: "Text",
        isPublic,
      });
    }
  });

  it("accepts an empty body and changes nothing", async () => {
    const { send, row } = await fixture(sharePermissions);
    const before = await row();
    expect((await send({})).status).toBe(200);
    expect(await row()).toEqual(before);
  });

  it("refuses to publish a private project together with another change", async () => {
    const { put, row, project } = await fixture(sharePermissions);
    const before = await row();

    // An old tab saves a new name with the visibility it loaded earlier.
    for (const change of [
      { name: "Renamed" },
      { slug: `${project.slug}X` },
      { icon: "Rocket" },
      { description: "New text" },
    ]) {
      const response = await put({ ...change, isPublic: true });
      expect(response.status).toBe(409);
      expect(await response.text()).toContain("Reload the page");
    }
    expect(await row()).toEqual(before);
  });

  it("publishes when an old client repeats the stored fields", async () => {
    const { put, stored, project } = await fixture(sharePermissions);
    await setProject(project.id, {
      description: null,
      icon: null,
      isPublic: null,
    });
    const response = await put({
      description: "",
      icon: "Layout",
      isPublic: true,
    });
    expect(response.status).toBe(200);
    expect(await stored()).toBe(true);
  });

  it("allows closing a public project together with another change", async () => {
    const { put, row, project } = await fixture(sharePermissions);
    await setProject(project.id, { isPublic: true });
    expect((await put({ name: "Renamed", isPublic: false })).status).toBe(200);
    expect(await row()).toMatchObject({ name: "Renamed", isPublic: false });
  });

  it("applies the same rule to a scoped API key", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    mockAnonymousSession();
    const key = `kaneo_test_${randomUUID()}`;
    await db.insert(schema.apikeyTable).values({
      referenceId: member.user.id,
      userId: member.user.id,
      key: createHash("sha256").update(key).digest("base64url"),
      name: "update-only key",
      createdAt: new Date(),
      updatedAt: new Date(),
      permissions: JSON.stringify({ project: ["read", "update"] }),
      enabled: true,
    });
    const { app } = createApp();
    const response = await app.request(`/api/project/${project.id}`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        name: project.name,
        icon: project.icon ?? "Layout",
        slug: project.slug,
        description: project.description ?? "",
        isPublic: true,
      }),
    });
    expect(response.status).toBe(403);
  });
});
