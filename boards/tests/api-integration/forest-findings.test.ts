import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { createProjectFixture } from "./helpers/fixtures";
import { createForest } from "./helpers/forest";
import { addRestrictedMember } from "./helpers/forest-members";

// TB-170 (S23-4): one finding of CI or a review becomes one bug card; a
// repeat comments, a closed one that comes back is a new linked card.
const fp = (text: string) => createHash("sha256").update(text).digest("hex");
const RUN = "https://github.com/acme/repo/actions/runs/1";

function finding(projectId: string, fingerprint: string, runUrl = RUN) {
  return {
    projectId,
    fingerprint,
    source: "react-doctor",
    title: "react-doctor: no-array-index-key",
    description: "apps/web/src/a.tsx:12 — key={index}",
    files: ["apps/web/src/a.tsx:12"],
    runUrl,
  };
}

async function findingComments(taskId: string) {
  return db
    .select({ content: schema.activityTable.content })
    .from(schema.activityTable)
    .where(
      and(
        eq(schema.activityTable.taskId, taskId),
        eq(schema.activityTable.type, "comment"),
      ),
    );
}

async function closeCard(projectId: string, taskId: string) {
  const [done] = await db
    .select()
    .from(schema.columnTable)
    .where(
      and(
        eq(schema.columnTable.projectId, projectId),
        eq(schema.columnTable.isFinal, true),
      ),
    );
  if (!done) throw new Error("no final column");
  await db
    .update(schema.taskTable)
    .set({ status: done.slug, columnId: done.id })
    .where(eq(schema.taskTable.id, taskId));
}

describe("API integration: findings to bug cards (TB-170, S23-4)", () => {
  beforeEach(resetTestDatabase);

  it("makes one card, comments once per run and does not repeat itself", async () => {
    const forest = await createForest();
    const p = forest.project.id;
    const print = fp("react-doctor\0no-array-index-key\0a.tsx\0key={index}");

    const first = await forest.agent("/findings", finding(p, print));
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ action: "created", regressionOf: null });
    const taskId = first.body.taskId as string;

    const [meta] = await db
      .select()
      .from(schema.cardMetaTable)
      .where(eq(schema.cardMetaTable.taskId, taskId));
    expect(meta).toMatchObject({
      kind: "bug",
      severity: "medium",
      fingerprint: print,
      findingSource: "react-doctor",
      files: ["apps/web/src/a.tsx:12"],
    });

    const again = await forest.agent("/findings", finding(p, print));
    expect(again.body).toEqual({
      taskId,
      action: "unchanged",
      regressionOf: null,
    });
    expect(await findingComments(taskId)).toHaveLength(0);

    const next = await forest.agent("/findings", finding(p, print, `${RUN}2`));
    expect(next.body).toMatchObject({ taskId, action: "commented" });
    const nextAgain = await forest.agent(
      "/findings",
      finding(p, print, `${RUN}2`),
    );
    expect(nextAgain.body).toMatchObject({ taskId, action: "unchanged" });
    expect(await findingComments(taskId)).toEqual([
      { content: `Повтор находки: ${RUN}2` },
    ]);

    const other = await forest.agent("/findings", finding(p, fp("other")));
    expect(other.body).toMatchObject({ action: "created" });
    expect(other.body.taskId).not.toBe(taskId);

    const list = await forest.agentApi(
      "GET",
      `/task/tasks/${p}?fingerprint=${print}`,
    );
    expect(list.status).toBe(200);
    const data = list.body.data as {
      columns: { tasks: { id: string }[] }[];
      archivedTasks: { id: string }[];
      plannedTasks: { id: string }[];
    };
    const ids = [
      ...data.columns.flatMap((column) => column.tasks),
      ...data.archivedTasks,
      ...data.plannedTasks,
    ].map((task) => task.id);
    expect(ids).toEqual([taskId]);
    const badFilter = await forest.agentApi(
      "GET",
      `/task/tasks/${p}?fingerprint=nothex`,
    );
    expect(badFilter.status).toBe(400);
  });

  it("a closed finding that comes back is a new card linked to the old one", async () => {
    const forest = await createForest();
    const p = forest.project.id;
    const print = fp("regression");
    const first = await forest.agent("/findings", finding(p, print));
    await closeCard(p, first.body.taskId);

    const back = await forest.agent("/findings", finding(p, print, `${RUN}9`));
    expect(back.body).toMatchObject({
      action: "created",
      regressionOf: first.body.taskId,
    });
    const [relation] = await db
      .select()
      .from(schema.taskRelationTable)
      .where(eq(schema.taskRelationTable.sourceTaskId, back.body.taskId));
    expect(relation).toMatchObject({
      targetTaskId: first.body.taskId,
      relationType: "related",
    });
    const [card] = await db
      .select({ description: schema.taskTable.description })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, back.body.taskId));
    expect(card?.description).toContain("Регрессия");
  });

  it("two reports of one new fingerprint at once give one card", async () => {
    const forest = await createForest();
    const p = forest.project.id;
    const print = fp("race");
    const results = await Promise.all([
      forest.agent("/findings", finding(p, print, `${RUN}a`)),
      forest.agent("/findings", finding(p, print, `${RUN}b`)),
    ]);
    const actions = results.map((r) => r.body.action).sort();
    expect(actions).toEqual(["commented", "created"]);
    const cards = await db
      .select()
      .from(schema.cardMetaTable)
      .where(eq(schema.cardMetaTable.fingerprint, print));
    expect(cards).toHaveLength(1);
  });

  it("does not touch or name a card of a project the caller cannot open", async () => {
    const forest = await createForest();
    const ws = forest.workspace.id;
    const { project: open } = await createProjectFixture({ workspaceId: ws });
    const member = await addRestrictedMember(ws);
    await db.insert(schema.workspaceMemberProjectTable).values({
      workspaceId: ws,
      userId: member.id,
      projectId: open.id,
    });
    const asRestricted = async (fingerprint: string) => {
      mockAuthenticatedSession(member);
      const { app } = createApp();
      const response = await app.request(`/api/forest/${ws}/findings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(finding(open.id, fingerprint, `${RUN}7`)),
      });
      return { status: response.status, text: await response.text() };
    };

    const hiddenOpen = await forest.agent(
      "/findings",
      finding(forest.project.id, fp("hidden-open")),
    );
    const refused = await asRestricted(fp("hidden-open"));
    expect(refused.status).toBe(403);
    expect(refused.text).not.toContain(hiddenOpen.body.taskId);
    expect(await findingComments(hiddenOpen.body.taskId)).toHaveLength(0);

    const hiddenClosed = await forest.agent(
      "/findings",
      finding(forest.project.id, fp("hidden-closed")),
    );
    await closeCard(forest.project.id, hiddenClosed.body.taskId);
    const made = await asRestricted(fp("hidden-closed"));
    expect(made.status).toBe(200);
    expect(JSON.parse(made.text)).toMatchObject({
      action: "created",
      regressionOf: null,
    });
    expect(await db.select().from(schema.taskRelationTable)).toHaveLength(0);

    // The project the member may open works as before.
    const own = await asRestricted(fp("own"));
    expect(JSON.parse(own.text)).toMatchObject({ action: "created" });
  });

  it("an open card of an archived project does not swallow the finding", async () => {
    const forest = await createForest();
    const { project: old } = await createProjectFixture({
      workspaceId: forest.workspace.id,
    });
    const print = fp("archived-project");
    const first = await forest.agent("/findings", finding(old.id, print));
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, old.id));

    const back = await forest.agent(
      "/findings",
      finding(forest.project.id, print, `${RUN}8`),
    );
    expect(back.body).toMatchObject({
      action: "created",
      regressionOf: first.body.taskId,
    });
    expect(await findingComments(first.body.taskId)).toHaveLength(0);
  });

  it("redacts the files of a finding like its text", async () => {
    const forest = await createForest();
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const made = await forest.agent("/findings", {
      ...finding(forest.project.id, fp("files")),
      files: [`src/a.ts?token=${secret}`, "src/b.ts:3"],
    });
    const [meta] = await db
      .select({ files: schema.cardMetaTable.files })
      .from(schema.cardMetaTable)
      .where(eq(schema.cardMetaTable.taskId, made.body.taskId));
    expect(JSON.stringify(meta?.files)).not.toContain(secret);
    expect(meta?.files?.[1]).toBe("src/b.ts:3");
  });

  it("checks the body, the project and the caller's access", async () => {
    const forest = await createForest();
    const ws = forest.workspace.id;
    const p = forest.project.id;

    const bad = await forest.agent("/findings", {
      ...finding(p, "not-hex"),
    });
    expect(bad.status).toBe(400);

    const strange = await forest.agent("/findings", {
      ...finding(p, fp("x")),
      extra: true,
    });
    expect(strange.status).toBe(400);

    const foreign = await createForest();
    const elsewhere = await forest.agent(
      "/findings",
      finding(foreign.project.id, fp("y")),
    );
    expect([403, 404]).toContain(elsewhere.status);

    const member = await addRestrictedMember(ws);
    const { project: hidden } = await createProjectFixture({ workspaceId: ws });
    mockAuthenticatedSession(member);
    const { app } = createApp();
    const response = await app.request(`/api/forest/${ws}/findings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(finding(hidden.id, fp("z"))),
    });
    expect(response.status).toBe(403);
    const cards = await db
      .select()
      .from(schema.cardMetaTable)
      .where(eq(schema.cardMetaTable.workspaceId, ws));
    expect(cards).toHaveLength(0);
  });
});
