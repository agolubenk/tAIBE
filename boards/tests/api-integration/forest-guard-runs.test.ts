import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { auth } from "../../apps/api/src/auth";
import db, { schema } from "../../apps/api/src/database";
import { resetTestDatabase } from "./helpers/database";
import { addTask, createForest } from "./helpers/forest";

// TB-45 rule 7, acceptance 9 (the card route and access). Synthetic cards only.
// Fake secret assembled at runtime, so this file holds no key-shaped literal.
const join = (...parts: string[]) => parts.join("");
const SECRET = join("gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
const MARK = "[REDACTED:api_key]";

type Forest = Awaited<ReturnType<typeof createForest>>;

const MINUTE = 60_000;
const ago = (minutes: number) =>
  new Date(Date.now() - minutes * MINUTE).toISOString();
const url = (n: number) => `https://ci.example.test/runs/${n}`;

async function checkCard(
  forest: Forest,
  guard: Record<string, string> = { kind: "test", ref: "tests/smoke.test.ts" },
) {
  const card = await addTask(forest.project.id, "Сторож: дымовой тест");
  if (!card) throw new Error("task not created");
  await db.insert(schema.cardMetaTable).values({
    taskId: card.id,
    workspaceId: forest.workspace.id,
    permanence: "check",
    permanenceParams: { guard },
    updatedBy: "test",
  });
  return card;
}

const post = (forest: Forest, taskId: string, body: Record<string, unknown>) =>
  forest.owner(`/cards/${taskId}/guard-runs`, body);

const run = (
  status: "green" | "red",
  n: number,
  minutesAgo: number,
  extra: Record<string, unknown> = {},
) => ({ status, runUrl: url(n), ranAt: ago(minutesAgo), ...extra });

async function bugsOf(taskId: string) {
  return db
    .select({
      id: schema.taskTable.id,
      description: schema.taskTable.description,
    })
    .from(schema.taskRelationTable)
    .innerJoin(
      schema.taskTable,
      eq(schema.taskTable.id, schema.taskRelationTable.targetTaskId),
    )
    .where(
      and(
        eq(schema.taskRelationTable.sourceTaskId, taskId),
        eq(schema.taskRelationTable.relationType, "subtask"),
      ),
    );
}

async function commentsOf(taskId: string) {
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

async function runsOf(taskId: string) {
  return db
    .select()
    .from(schema.guardRunTable)
    .where(eq(schema.guardRunTable.taskId, taskId));
}

describe("API integration: guard runs of a check card (TB-45 rule 7)", () => {
  beforeEach(resetTestDatabase);

  it("opens a child bug with the link, comments on the next red, keeps one row per runUrl", async () => {
    const forest = await createForest();
    const card = await checkCard(forest);

    const first = await post(
      forest,
      card.id,
      run("red", 1, 30, { summary: "упал вход" }),
    );
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      applied: true,
      bugCreated: true,
      commented: false,
    });
    const [bug] = await bugsOf(card.id);
    expect(bug?.id).toBe(first.body.bugTaskId);
    expect(bug?.description).toContain(url(1));
    const [meta] = await db
      .select()
      .from(schema.cardMetaTable)
      .where(eq(schema.cardMetaTable.taskId, first.body.bugTaskId));
    expect(meta).toMatchObject({ kind: "bug", severity: "medium" });

    const second = await post(forest, card.id, run("red", 2, 20));
    expect(second.body).toMatchObject({
      applied: true,
      bugCreated: false,
      commented: true,
      bugTaskId: first.body.bugTaskId,
    });
    expect(await bugsOf(card.id)).toHaveLength(1);
    const comments = await commentsOf(first.body.bugTaskId);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.content).toContain(url(2));

    const repeat = await post(forest, card.id, run("red", 2, 20));
    expect(repeat.status).toBe(200);
    expect(repeat.body).toMatchObject({ duplicate: true, id: second.body.id });
    expect(await runsOf(card.id)).toHaveLength(2);
    expect(await commentsOf(first.body.bugTaskId)).toHaveLength(1);
  });

  it("gives one bug for two reds at once", async () => {
    const forest = await createForest();
    const card = await checkCard(forest);
    const [a, b] = await Promise.all([
      post(forest, card.id, run("red", 1, 10)),
      post(forest, card.id, run("red", 2, 9)),
    ]);
    expect([a?.status, b?.status]).toEqual([200, 200]);
    expect(await bugsOf(card.id)).toHaveLength(1);
    expect(
      [a?.body.bugCreated, b?.body.bugCreated].filter(Boolean),
    ).toHaveLength(1);
  });

  it("lets a green rerun of the last red reach the card, keeps an older run as history", async () => {
    const forest = await createForest();
    const card = await checkCard(forest);
    const createdAt = ago(30);
    const red = await post(
      forest,
      card.id,
      run("red", 1, 30, { runCreatedAt: createdAt }),
    );
    const rerun = await post(
      forest,
      card.id,
      run("green", 2, 25, { runCreatedAt: createdAt, attempt: 2 }),
    );
    expect(rerun.body).toMatchObject({ applied: true, bugCreated: false });

    // A slow red of an older commit, the newest by ranAt: history only.
    const older = await post(
      forest,
      card.id,
      run("red", 3, 1, { runCreatedAt: ago(60) }),
    );
    expect(older.body).toMatchObject({
      applied: false,
      bugCreated: false,
      commented: false,
      bugTaskId: null,
    });
    expect(await bugsOf(card.id)).toHaveLength(1);
    expect(await commentsOf(red.body.bugTaskId)).toHaveLength(0);
  });

  it("opens a new bug when the bug of the last red was deleted", async () => {
    const forest = await createForest();
    const card = await checkCard(forest);
    const first = await post(forest, card.id, run("red", 1, 30));
    await db
      .delete(schema.taskTable)
      .where(eq(schema.taskTable.id, first.body.bugTaskId));
    const next = await post(forest, card.id, run("red", 2, 20));
    expect(next.body).toMatchObject({ bugCreated: true });
    expect(next.body.bugTaskId).not.toBe(first.body.bugTaskId);
  });

  it("stores the summary redacted", async () => {
    const forest = await createForest();
    const card = await checkCard(forest);
    await post(
      forest,
      card.id,
      run("green", 1, 5, { summary: `токен ${SECRET}` }),
    );
    const [row] = await runsOf(card.id);
    expect(row?.summary).toContain(MARK);
    expect(row?.summary).not.toContain(SECRET);
  });

  it("puts a secret of the link and the summary into the bug and its comment only redacted", async () => {
    const forest = await createForest();
    const card = await checkCard(forest);
    const secretRun = (n: number, minutesAgo: number) =>
      run("red", n, minutesAgo, {
        runUrl: `${url(n)}?token=${SECRET}`,
        summary: `лог: ${SECRET}`,
      });
    expect((await post(forest, card.id, secretRun(1, 5))).status).toBe(200);
    expect((await post(forest, card.id, secretRun(2, 4))).status).toBe(200);
    expect((await post(forest, card.id, secretRun(2, 4))).status).toBe(200);

    const runs = await runsOf(card.id);
    expect(runs.map((row) => row.runUrl).sort()).toEqual([
      `${url(1)}?token=${MARK}`,
      `${url(2)}?token=${MARK}`,
    ]);
    const [bug] = await bugsOf(card.id);
    expect(bug?.description).toContain(`${url(1)}?token=${MARK}`);
    expect(bug?.description).toContain(`лог: ${MARK}`);
    expect(bug?.description).not.toContain(SECRET);
    const comments = await commentsOf(bug?.id ?? "");
    expect(comments).toHaveLength(1);
    expect(comments[0]?.content).toContain(`${url(2)}?token=${MARK}`);
    expect(comments[0]?.content).not.toContain(SECRET);
  });
});

describe("API integration: guard run route refusals (TB-45 acceptance 9)", () => {
  beforeEach(resetTestDatabase);

  it("refuses an agent key, a card that is not check, a ci card and an unknown workspace", async () => {
    const forest = await createForest();
    const card = await checkCard(forest);
    const agent = await forest.agent(
      `/cards/${card.id}/guard-runs`,
      run("red", 1, 5),
    );
    expect(agent.status).toBe(403);
    expect(String(agent.body?.message)).toContain("owner_session_required");

    const plain = await addTask(forest.project.id, "Обычная");
    if (!plain) throw new Error("task not created");
    const notCheck = await post(forest, plain.id, run("red", 2, 5));
    expect(notCheck.status).toBe(409);
    expect(String(notCheck.body?.message)).toContain("not_check");

    const ci = await checkCard(forest, {
      kind: "ci",
      ref: ".github/workflows/ci.yml",
      repo: "owner/repo",
    });
    const ciRun = await post(forest, ci.id, run("red", 3, 5));
    expect(ciRun.status).toBe(409);
    expect(String(ciRun.body?.message)).toContain("ci_card");

    const unknown = await forest.ownerApi(
      "POST",
      `/forest/no-such-workspace/cards/${card.id}/guard-runs`,
      run("red", 4, 5),
    );
    expect(unknown.status).toBe(404);
    expect(await runsOf(card.id)).toHaveLength(0);
  });

  it("refuses a time from the future, a long summary, a body over 8 KB and a link with a password", async () => {
    const forest = await createForest();
    const card = await checkCard(forest);
    const future = new Date(Date.now() + 10 * MINUTE).toISOString();
    const late = await post(forest, card.id, {
      ...run("red", 1, 0),
      ranAt: future,
    });
    expect(late.status).toBe(400);
    expect(String(late.body?.message)).toContain("run_in_future");
    const lateCreated = await post(
      forest,
      card.id,
      run("red", 2, 1, { runCreatedAt: future }),
    );
    expect(lateCreated.status).toBe(400);

    const long = await post(
      forest,
      card.id,
      run("red", 3, 1, { summary: "я".repeat(501) }),
    );
    expect(long.status).toBe(400);
    const fits = await post(
      forest,
      card.id,
      run("green", 4, 1, { summary: "я".repeat(500) }),
    );
    expect(fits.status).toBe(200);

    const big = await post(
      forest,
      card.id,
      run("red", 5, 1, { pad: "x".repeat(9000) }),
    );
    expect(big.status).toBe(413);

    const withUser = await post(
      forest,
      card.id,
      run("red", 6, 1, {
        runUrl: `https://ci:${SECRET}@ci.example.test/runs/6`,
      }),
    );
    expect(withUser.status).toBe(400);
    expect(JSON.stringify(withUser.body)).not.toContain(SECRET);
    expect(await runsOf(card.id)).toHaveLength(1);
  });
});

// The workspace route (rule 7): CI runs by repo and workflow path.
const gh = (repo: string, n: number) =>
  `https://github.com/${repo}/actions/runs/${n}`;

const ciRun = (
  n: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => {
  const at = ago(5);
  return {
    repo: "acme/app",
    path: ".github/workflows/ci.yml@refs/heads/main",
    runUrl: gh("acme/app", n),
    runId: n,
    status: "red",
    ranAt: at,
    runCreatedAt: at,
    attempt: 1,
    ...extra,
  };
};

async function guardRunsKey(
  userId: string,
  metadata: Record<string, unknown>,
): Promise<string> {
  const { key } = await auth.api.createApiKey({
    body: { userId, name: "Guard runs", metadata },
  });
  return key;
}

const withKey = (
  forest: Forest,
  key: string,
  method: string,
  path: string,
  body?: unknown,
) => forest.agentApi(method, path, body, { "x-api-key": key });

describe("API integration: CI runs through the workspace route (TB-45 rule 7)", () => {
  beforeEach(resetTestDatabase);

  it("records a run on the ci cards of the repo and workflow only", async () => {
    const forest = await createForest();
    const byPath = await checkCard(forest, {
      kind: "ci",
      ref: ".github/workflows/ci.yml",
      repo: "Acme/App",
    });
    const byFile = await checkCard(forest, {
      kind: "ci",
      ref: "ci.yml",
      repo: "acme/app",
    });
    const otherRepo = await checkCard(forest, {
      kind: "ci",
      ref: "ci.yml",
      repo: "other/app",
    });
    const otherFlow = await checkCard(forest, {
      kind: "ci",
      ref: "deploy.yml",
      repo: "acme/app",
    });
    const notCi = await checkCard(forest, { kind: "test", ref: "ci.yml" });

    const run = await forest.owner("/guard-runs", ciRun(1));
    expect(run.status).toBe(200);
    expect(run.body).toEqual({ matched: 2 });
    for (const card of [byPath, byFile]) {
      const [row] = await runsOf(card.id);
      expect(row).toMatchObject({ source: "manual", runId: 1, status: "red" });
      expect(await bugsOf(card.id)).toHaveLength(1);
    }
    for (const card of [otherRepo, otherFlow, notCi]) {
      expect(await runsOf(card.id)).toHaveLength(0);
    }

    const none = await forest.owner(
      "/guard-runs",
      ciRun(2, { repo: "acme/none", runUrl: gh("acme/none", 2) }),
    );
    expect(none.status).toBe(200);
    expect(none.body).toEqual({ matched: 0 });
  });

  // The Nerve sends at least once: a repeat after a timeout must not double
  // a run or a bug; a rerun of the run comes with its own …/attempts/N url.
  it("answers a repeat of a run with the same matched and no new row, takes a rerun", async () => {
    const forest = await createForest();
    const card = await checkCard(forest, {
      kind: "ci",
      ref: "ci.yml",
      repo: "acme/app",
    });
    const first = ciRun(1);

    for (let i = 0; i < 2; i += 1) {
      const sent = await forest.owner("/guard-runs", first);
      expect(sent.status).toBe(200);
      expect(sent.body).toEqual({ matched: 1 });
    }
    expect(await runsOf(card.id)).toHaveLength(1);
    expect(await bugsOf(card.id)).toHaveLength(1);

    const rerun = await forest.owner("/guard-runs", {
      ...first,
      runUrl: `${String(first.runUrl)}/attempts/2`,
      attempt: 2,
      status: "green",
      ranAt: new Date().toISOString(),
    });
    expect(rerun.status).toBe(200);
    expect(rerun.body).toEqual({ matched: 1 });
    const rows = await runsOf(card.id);
    expect(
      rows
        .map((row) => [row.attempt, row.status])
        .sort((a, b) => Number(a[0]) - Number(b[0])),
    ).toEqual([
      [1, "red"],
      [2, "green"],
    ]);
    expect(await bugsOf(card.id)).toHaveLength(1);
  });

  it("takes a guard-runs key only for its repos, on this route, in its workspace", async () => {
    const forest = await createForest();
    const card = await checkCard(forest, {
      kind: "ci",
      ref: "ci.yml",
      repo: "acme/app",
    });
    await checkCard(forest, { kind: "ci", ref: "ci.yml", repo: "other/app" });
    const key = await guardRunsKey(forest.ownerId, {
      access: "guard-runs",
      workspaceId: forest.workspace.id,
      guardRepos: ["acme/app"],
    });
    const route = `/forest/${forest.workspace.id}/guard-runs`;

    const ok = await withKey(forest, key, "POST", route, ciRun(1));
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ matched: 1 });
    const [row] = await runsOf(card.id);
    expect(row?.source).toBe("nerve");

    const foreignRepo = await withKey(
      forest,
      key,
      "POST",
      route,
      ciRun(2, { repo: "other/app", runUrl: gh("other/app", 2) }),
    );
    expect(foreignRepo.status).toBe(403);
    expect(String(foreignRepo.body?.message)).toContain("repo_not_allowed");

    for (const [method, path, body] of [
      ["GET", `/forest/${forest.workspace.id}/fires`, undefined],
      [
        "POST",
        `/forest/${forest.workspace.id}/cards/${card.id}/guard-runs`,
        run("red", 3, 1),
      ],
      ["GET", "/workspace", undefined],
    ] as const) {
      const refused = await withKey(forest, key, method, path, body);
      expect(refused.status, path).toBe(403);
    }

    const other = await createForest();
    const elsewhere = await withKey(
      forest,
      key,
      "POST",
      `/forest/${other.workspace.id}/guard-runs`,
      ciRun(4),
    );
    expect(elsewhere.status).toBe(403);

    const unscoped = await guardRunsKey(forest.ownerId, {
      access: "guard-runs",
      guardRepos: ["acme/app"],
    });
    const noWorkspace = await withKey(
      forest,
      unscoped,
      "POST",
      route,
      ciRun(5),
    );
    expect(noWorkspace.status).toBe(403);

    // A member may make a key with the same metadata: it is not the owner's.
    const [member] = await db
      .insert(schema.userTable)
      .values({
        id: `user-member-${Date.now()}`,
        email: `member-${Date.now()}@example.com`,
        emailVerified: true,
        name: "Member",
      })
      .returning();
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: forest.workspace.id,
      userId: member!.id,
      role: "member",
      joinedAt: new Date(),
    });
    const memberKey = await guardRunsKey(member!.id, {
      access: "guard-runs",
      workspaceId: forest.workspace.id,
      guardRepos: ["acme/app"],
    });
    const byMember = await withKey(forest, memberKey, "POST", route, ciRun(7));
    expect(byMember.status).toBe(403);
    expect(String(byMember.body?.message)).toContain("owner issued it");

    const agent = await forest.agent("/guard-runs", ciRun(6));
    expect(agent.status).toBe(403);
    expect(String(agent.body?.message)).toContain("owner_session_required");
    expect(await runsOf(card.id)).toHaveLength(1);
  });

  it("refuses a run link of another repo, a long summary, a big body and an unknown workspace", async () => {
    const forest = await createForest();
    const card = await checkCard(forest, {
      kind: "ci",
      ref: "ci.yml",
      repo: "acme/app",
    });
    const foreignLink = await forest.owner(
      "/guard-runs",
      ciRun(1, { runUrl: gh("evil/app", 1) }),
    );
    expect(foreignLink.status).toBe(400);
    const long = await forest.owner(
      "/guard-runs",
      ciRun(2, { summary: "я".repeat(501) }),
    );
    expect(long.status).toBe(400);
    const big = await forest.owner(
      "/guard-runs",
      ciRun(3, { summary: "x".repeat(9000) }),
    );
    expect(big.status).toBe(413);
    const future = new Date(Date.now() + 10 * MINUTE).toISOString();
    const late = await forest.owner("/guard-runs", ciRun(4, { ranAt: future }));
    expect(late.status).toBe(400);
    const unknown = await forest.ownerApi(
      "POST",
      "/forest/no-such-workspace/guard-runs",
      ciRun(5),
    );
    expect(unknown.status).toBe(404);
    expect(await runsOf(card.id)).toHaveLength(0);
  });
});
