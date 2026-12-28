import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { GitHubBindingError } from "../../apps/api/src/plugins/github/config";
import { handlePullRequestLabeled } from "../../apps/api/src/plugins/github/webhooks/pull-request-labeled";
import { handlePullRequestOpened } from "../../apps/api/src/plugins/github/webhooks/pull-request-opened";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

// TB-172 (S23-6): review on a button. The route sets the label through the
// GitHub App; the labeled/unlabeled webhooks keep the state in the link.
const github = vi.hoisted(() => ({
  pull: {} as Record<string, unknown>,
  added: [] as unknown[],
  created: [] as unknown[],
  app: true,
  repositoryId: 2,
  labelExists: false,
  bounded: [] as unknown[],
  fail: {} as { connect?: Error; pull?: Error; add?: Error },
}));

const status = (code: number) =>
  Object.assign(new Error(`GitHub ${code}`), { status: code });

vi.mock("../../apps/api/src/plugins/github/utils/github-app", () => ({
  getGithubApp: () => (github.app ? {} : null),
  // The real function compares the repository id in the same way.
  getVerifiedInstallationOctokit: async (
    config: { repositoryId?: number },
    bounded?: boolean,
  ) => {
    github.bounded.push(bounded);
    if (github.fail.connect) throw github.fail.connect;
    if (config.repositoryId !== github.repositoryId)
      throw new GitHubBindingError("GitHub repository identity changed");
    return {
      rest: {
        pulls: {
          get: async () => {
            if (github.fail.pull) throw github.fail.pull;
            return { data: github.pull };
          },
        },
        issues: {
          getLabel: async () => {
            if (github.labelExists) return { data: {} };
            throw Object.assign(new Error("Not Found"), { status: 404 });
          },
          createLabel: async (args: unknown) => {
            github.created.push(args);
            return { data: {} };
          },
          addLabels: async (args: unknown) => {
            if (github.fail.add) throw github.fail.add;
            github.added.push(args);
            return { data: [] };
          },
        },
      },
    };
  },
}));

const REPO = { id: 2, owner: { login: "acme" }, name: "repo" };

function pull(over: Record<string, unknown> = {}) {
  return {
    number: 7,
    state: "open",
    merged: false,
    labels: [],
    head: { ref: "feature/x", repo: { id: 2 } },
    base: { repo: { id: 2 } },
    ...over,
  };
}

async function fixture(resourceType = "pull_request") {
  const member = await createWorkspaceMember({ role: "owner" });
  const { project, columns } = await createProjectFixture({
    workspaceId: member.workspace.id,
  });
  const [integration] = await db
    .insert(schema.integrationTable)
    .values({
      projectId: project.id,
      type: "github",
      isActive: true,
      config: JSON.stringify({
        repositoryOwner: "acme",
        repositoryName: "repo",
        installationId: 1,
        repositoryId: 2,
        verifiedGithubAccountId: "4",
        verifiedByUserId: member.user.id,
      }),
    })
    .returning();
  const [task] = await db
    .insert(schema.taskTable)
    .values({
      projectId: project.id,
      number: 1,
      title: "Task",
      status: "to-do",
      columnId: columns.todo.id,
      priority: "medium",
      position: 1,
    })
    .returning();
  if (!integration || !task) throw new Error("fixture not created");
  const [link] = await db
    .insert(schema.externalLinkTable)
    .values({
      taskId: task.id,
      integrationId: resourceType === "url" ? null : integration.id,
      resourceType,
      externalId: resourceType === "url" ? "https://example.com" : "7",
      url: "https://github.com/acme/repo/pull/7",
      metadata: JSON.stringify({ state: "open", merged: false }),
    })
    .returning();
  if (!link) throw new Error("link not created");
  return { member, task, link };
}

async function press(f: Awaited<ReturnType<typeof fixture>>, admin = true) {
  // S23-6: the owner's own browser session = an instance admin, no token.
  mockAuthenticatedSession({
    ...f.member.user,
    role: admin ? "admin" : "user",
  } as never);
  const { app } = createApp();
  const response = await app.request(
    `/api/external-link/task/${f.task.id}/${f.link.id}/review-request`,
    { method: "POST" },
  );
  return { status: response.status, body: await response.json() };
}

async function metadata(linkId: string) {
  const [row] = await db
    .select({ metadata: schema.externalLinkTable.metadata })
    .from(schema.externalLinkTable)
    .where(eq(schema.externalLinkTable.id, linkId));
  return row?.metadata ? JSON.parse(row.metadata) : null;
}

async function store(linkId: string, value: Record<string, unknown>) {
  await db
    .update(schema.externalLinkTable)
    .set({ metadata: JSON.stringify(value) })
    .where(eq(schema.externalLinkTable.id, linkId));
}

const labelEvent = (action: string, name = "review-requested") => ({
  action,
  label: { name },
  pull_request: { number: 7 },
  installation: { id: 1 },
  repository: REPO,
});

const reopen = (labels: { name: string }[] = []) =>
  handlePullRequestOpened({
    action: "reopened",
    pull_request: {
      number: 7,
      state: "open",
      merged: false,
      head: { ref: "feature/x", repo: { id: 2 } },
      base: { repo: { id: 2 } },
      labels,
      title: "x",
      body: null,
      html_url: "https://github.com/acme/repo/pull/7",
      draft: false,
      user: null,
    },
    installation: { id: 1 },
    repository: REPO,
  });

describe("API integration: review on a button (TB-172, S23-6)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    github.pull = pull();
    github.added = [];
    github.created = [];
    github.app = true;
    github.repositoryId = 2;
    github.labelExists = false;
    github.bounded = [];
    github.fail = {};
  });

  it("sets the label once and keeps the running state in the link", async () => {
    const f = await fixture();
    const first = await press(f);
    expect(first.status).toBe(200);
    expect(first.body.metadata).toMatchObject({
      reviewRequested: true,
      fromFork: false,
      state: "open",
    });
    expect(await metadata(f.link.id)).toMatchObject({ reviewRequested: true });
    expect(github.bounded).toEqual([true]);
    expect(github.created).toHaveLength(1);
    expect(github.added).toEqual([
      expect.objectContaining({
        owner: "acme",
        repo: "repo",
        issue_number: 7,
        labels: ["review-requested"],
      }),
    ]);

    github.pull = pull({ labels: [{ name: "review-requested" }] });
    const again = await press(f);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("REVIEW_RUNNING");
    expect(github.added).toHaveLength(1);
    expect(github.created).toHaveLength(1);
  });

  it("refuses a fork, a closed pull request and a plain link without a label", async () => {
    const f = await fixture();
    github.pull = pull({ head: { ref: "x", repo: { id: 9 } } });
    const fork = await press(f);
    expect(fork.status).toBe(422);
    expect(fork.body.code).toBe("PR_FROM_FORK");
    expect(await metadata(f.link.id)).toMatchObject({ fromFork: true });

    github.pull = pull({ state: "closed" });
    const closed = await press(f);
    expect(closed.status).toBe(409);
    expect(closed.body.code).toBe("PR_CLOSED");
    expect(await metadata(f.link.id)).toMatchObject({ state: "closed" });
    expect(github.added).toEqual([]);

    const plain = await fixture("url");
    const notPr = await press(plain);
    expect(notPr.status).toBe(400);
    expect(notPr.body.code).toBe("NOT_A_PULL_REQUEST");
  });

  it("lets only the owner's browser session press the button", async () => {
    const f = await fixture();
    const member = await press(f, false);
    expect(member.status).toBe(403);
    expect(member.body.code).toBe("OWNER_SESSION_REQUIRED");
    expect(github.added).toEqual([]);
  });

  it("says when the instance has no GitHub App", async () => {
    const f = await fixture();
    github.app = false;
    const missing = await press(f);
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe("GITHUB_APP_MISSING");
  });

  it("asks to reconnect when the binding does not hold", async () => {
    const f = await fixture();
    github.repositoryId = 3;
    const moved = await press(f);
    expect(moved.status).toBe(400);
    expect(moved.body.code).toBe("GITHUB_APP_MISSING");

    github.fail = { connect: status(404) };
    expect((await press(f)).body.code).toBe("GITHUB_APP_MISSING");

    await db.update(schema.integrationTable).set({ config: "{" });
    const broken = await press(f);
    expect(broken.status).toBe(400);
    expect(broken.body.code).toBe("GITHUB_APP_MISSING");
    expect(github.added).toEqual([]);
  });

  it.each([
    ["the token", { connect: new Error("timed out") }],
    ["the pull request", { pull: status(500) }],
    ["the label", { add: status(403) }],
  ])("502 when GitHub fails on %s; the link stays", async (_name, fail) => {
    const f = await fixture();
    const before = await metadata(f.link.id);
    github.fail = fail;
    const failed = await press(f);
    expect(failed.status).toBe(502);
    expect(failed.body.code).toBe("GITHUB_UNAVAILABLE");
    expect(await metadata(f.link.id)).toEqual(before);
  });

  it("404 for a pull request that is gone, 400 for a link without a number", async () => {
    const f = await fixture();
    github.fail = { pull: status(404) };
    const gone = await press(f);
    expect(gone.status).toBe(404);
    expect(gone.body.code).toBe("PR_NOT_FOUND");

    await db
      .update(schema.externalLinkTable)
      .set({ externalId: "acme/repo" })
      .where(eq(schema.externalLinkTable.id, f.link.id));
    const odd = await press(f);
    expect(odd.status).toBe(400);
    expect(odd.body.code).toBe("NOT_A_PULL_REQUEST");
  });

  it("does not create a label that the repository has, in any case", async () => {
    const f = await fixture();
    github.labelExists = true;
    expect((await press(f)).status).toBe(200);
    expect(github.created).toEqual([]);

    github.pull = pull({ labels: [{ name: "Review-Requested" }] });
    expect((await press(f)).body.code).toBe("REVIEW_RUNNING");
  });

  it("keeps the other metadata of the link on every write", async () => {
    const f = await fixture();
    const other = { branch: "feature/x", author: "octocat" };
    const reviewDoneAt = "2026-11-14T15:00:00.000Z";
    await store(f.link.id, { ...other, state: "open", reviewDoneAt });

    github.pull = pull({ state: "closed" });
    await press(f);
    expect(await metadata(f.link.id)).toMatchObject({ ...other, reviewDoneAt });

    // A new run drops the time of the last one.
    github.pull = pull();
    await press(f);
    expect(await metadata(f.link.id)).toMatchObject({
      ...other,
      reviewRequested: true,
      reviewDoneAt: null,
    });

    await handlePullRequestLabeled(labelEvent("unlabeled"));
    expect(await metadata(f.link.id)).toMatchObject({
      ...other,
      state: "open",
      fromFork: false,
      reviewRequested: false,
    });
    await handlePullRequestLabeled(labelEvent("labeled"));
    await reopen();
    expect(await metadata(f.link.id)).toMatchObject(other);
  });

  it("webhooks: the label on is running, off is done; other labels change nothing", async () => {
    const f = await fixture();
    await handlePullRequestLabeled(labelEvent("labeled", "bug"));
    expect(await metadata(f.link.id)).not.toHaveProperty("reviewRequested");

    await handlePullRequestLabeled(labelEvent("labeled", "Review-Requested"));
    const running = await metadata(f.link.id);
    expect(running).toMatchObject({ reviewRequested: true });

    await handlePullRequestLabeled(labelEvent("unlabeled", "bug"));
    expect(await metadata(f.link.id)).toEqual(running);

    await handlePullRequestLabeled(labelEvent("unlabeled"));
    const done = await metadata(f.link.id);
    expect(done.reviewRequested).toBe(false);
    expect(Date.parse(done.reviewDoneAt)).not.toBeNaN();
  });

  it("webhooks: two tasks that link one pull request both follow the label", async () => {
    const f = await fixture();
    const { id: _task, ...task } = f.task;
    const [second] = await db
      .insert(schema.taskTable)
      .values({ ...task, number: 2, position: 2 })
      .returning();
    const { id: _link, ...link } = f.link;
    const [twin] = await db
      .insert(schema.externalLinkTable)
      .values({ ...link, taskId: second?.id ?? "" })
      .returning();

    for (const [action, on] of [
      ["labeled", true],
      ["unlabeled", false],
    ] as const) {
      await handlePullRequestLabeled(labelEvent(action));
      for (const id of [f.link.id, twin?.id ?? ""])
        expect(await metadata(id)).toMatchObject({ reviewRequested: on });
    }
  });

  it("webhooks: a reopen opens the link again and follows the live label", async () => {
    const f = await fixture();
    const closed = {
      state: "closed",
      reviewRequested: true,
      reviewDoneAt: "2026-11-14T15:00:00.000Z",
    };
    await store(f.link.id, closed);
    await reopen();
    expect(await metadata(f.link.id)).toMatchObject({
      state: "open",
      reviewRequested: false,
      reviewDoneAt: null,
      fromFork: false,
    });

    await store(f.link.id, { ...closed, reviewRequested: false });
    await reopen([{ name: "review-requested" }]);
    expect(await metadata(f.link.id)).toMatchObject({
      state: "open",
      reviewRequested: true,
    });
  });
});
