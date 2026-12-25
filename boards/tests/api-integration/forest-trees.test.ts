import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { resetTestDatabase } from "./helpers/database";
import { createProjectFixture } from "./helpers/fixtures";
import { addTask, createForest, relate } from "./helpers/forest";

describe("API integration: forest page reads", () => {
  beforeEach(resetTestDatabase);

  it("lists trees with their branches and shows one tree root first", async () => {
    const forest = await createForest();
    const root = await addTask(forest.project.id, "Root");
    const branch = await addTask(forest.project.id, "Branch");
    const twig = await addTask(forest.project.id, "Twig");
    const lone = await addTask(forest.project.id, "Lone tree");
    if (!root || !branch || !twig || !lone) throw new Error("fixture");
    await relate(root.id, branch.id, "subtask");
    await relate(branch.id, twig.id, "subtask");

    const trees = await forest.owner("/trees");
    expect(trees.status).toBe(200);
    const byTitle = Object.fromEntries(
      trees.body.trees.map((tree: { title: string }) => [tree.title, tree]),
    );
    expect(Object.keys(byTitle).sort()).toEqual(["Lone tree", "Root"]);
    expect(byTitle.Root).toMatchObject({ branchCount: 2, lease: null });
    expect(byTitle["Lone tree"]).toMatchObject({ branchCount: 0 });

    const tree = await forest.owner(`/trees/${root.id}`);
    expect(tree.status).toBe(200);
    expect(
      tree.body.branches.map((b: { title: string; depth: number }) => [
        b.title,
        b.depth,
      ]),
    ).toEqual([
      ["Root", 0],
      ["Branch", 1],
      ["Twig", 2],
    ]);
    expect(tree.body.branches[2].parentId).toBe(branch.id);
  });

  it("names each tree's and branch's column next to the status", async () => {
    const forest = await createForest();
    const [custom] = await db
      .insert(schema.columnTable)
      .values({
        projectId: forest.project.id,
        name: "QA Check",
        slug: "qa-check",
        position: 9,
      })
      .returning();
    if (!custom) throw new Error("fixture");
    const root = await addTask(forest.project.id, "Root");
    const branch = await addTask(forest.project.id, "Branch");
    const planned = await addTask(forest.project.id, "Planned");
    if (!root || !branch || !planned) throw new Error("fixture");
    await relate(root.id, branch.id, "subtask");
    await db
      .update(schema.taskTable)
      .set({ status: "qa-check", columnId: custom.id })
      .where(eq(schema.taskTable.id, branch.id));
    await db
      .update(schema.taskTable)
      .set({ status: "planned" })
      .where(eq(schema.taskTable.id, planned.id));

    const trees = await forest.owner("/trees");
    expect(trees.status).toBe(200);
    const byTitle = Object.fromEntries(
      trees.body.trees.map((tree: { title: string }) => [tree.title, tree]),
    );
    expect(byTitle.Root).toMatchObject({
      status: "to-do",
      statusName: "To Do",
    });
    expect(byTitle.Planned).toHaveProperty("statusName", null);

    const tree = await forest.owner(`/trees/${root.id}`);
    expect(tree.status).toBe(200);
    const [rootBranch, childBranch] = tree.body.branches;
    expect(rootBranch).toMatchObject({ title: "Root", statusName: "To Do" });
    expect(childBranch).toMatchObject({
      title: "Branch",
      status: "qa-check",
      statusName: "QA Check",
    });
  });

  it("keeps a duplicate column slug from duplicating trees", async () => {
    const forest = await createForest();
    const root = await addTask(forest.project.id, "Root");
    if (!root) throw new Error("fixture");
    const [duplicate] = await db
      .insert(schema.columnTable)
      .values({
        projectId: forest.project.id,
        name: "Duplicate To Do",
        slug: "to-do",
        position: 50,
      })
      .returning();
    if (!duplicate) throw new Error("fixture");
    await db
      .update(schema.taskTable)
      .set({ columnId: duplicate.id })
      .where(eq(schema.taskTable.id, root.id));

    const trees = await forest.owner("/trees");
    expect(trees.status).toBe(200);
    expect(trees.body.trees).toHaveLength(1);
    expect(trees.body.trees[0]).toMatchObject({
      title: "Root",
      statusName: "Duplicate To Do",
    });
  });

  it("gives each project its own column name for the same slug", async () => {
    const forest = await createForest();
    const other = await createProjectFixture({
      workspaceId: forest.workspace.id,
      name: "Other project",
    });
    await db
      .update(schema.columnTable)
      .set({ name: "Backlog" })
      .where(eq(schema.columnTable.projectId, other.project.id));
    const first = await addTask(forest.project.id, "First");
    const second = await addTask(other.project.id, "Second");
    if (!first || !second) throw new Error("fixture");

    const trees = await forest.owner("/trees");
    expect(trees.status).toBe(200);
    const byTitle = Object.fromEntries(
      trees.body.trees.map((tree: { title: string }) => [tree.title, tree]),
    );
    expect(byTitle.First.statusName).toBe("To Do");
    expect(byTitle.Second.statusName).toBe("Backlog");
  });

  it("shows live leases without the fencing token", async () => {
    const forest = await createForest();
    const card = await addTask(forest.project.id, "Held");
    if (!card) throw new Error("fixture");
    const lease = await forest.agent("/leases", { taskId: card.id }, "dev-1");
    expect(lease.status).toBe(200);

    const leases = await forest.owner("/leases");
    expect(leases.status).toBe(200);
    expect(leases.body).toEqual([
      expect.objectContaining({ taskId: card.id, title: "Held" }),
    ]);
    expect(leases.body[0]).not.toHaveProperty("fencingToken");

    const trees = await forest.owner("/trees");
    expect(trees.body.trees[0].lease).toMatchObject({ holderKind: "agent" });
  });

  it("keeps another workspace's trees out", async () => {
    const forest = await createForest();
    const other = await createForest();
    const foreign = await addTask(other.project.id, "Foreign");
    if (!foreign) throw new Error("fixture");

    const byId = await forest.owner(`/trees/${foreign.id}`);
    expect(byId.status).toBe(404);
    const trees = await forest.owner("/trees");
    expect(trees.body.trees).toEqual([]);
  });
});
