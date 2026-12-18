import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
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
}));

vi.mock("../../apps/api/src/plugins/github/utils/github-app", () => ({
  getGithubApp: () => (github.app ? {} : null),
  getVerifiedInstallationOctokit: async () => ({
    rest: {
      pulls: { get: async () => ({ data: github.pull }) },
      issues: {
        getLabel: async () => {
          throw Object.assign(new Error("Not Found"), { status: 404 });
        },
        createLabel: async (args: unknown) => {
          github.created.push(args);
          return { data: {} };
        },
        addLabels: async (args: unknown) => {
          github.added.push(args);
          return { data: [] };
        },
      },
    },
  }),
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

describe("API integration: review on a button (TB-172, S23-6)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    github.pull = pull();
    github.added = [];
    github.created = [];
    github.app = true;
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

  it("webhooks: the label on is running, off is done; other labels change nothing", async () => {
    const f = await fixture();
    const event = (action: string, name = "review-requested") => ({
      action,
      label: { name },
      pull_request: { number: 7 },
      installation: { id: 1 },
      repository: REPO,
    });

    await handlePullRequestLabeled(event("labeled", "bug"));
    expect(await metadata(f.link.id)).not.toHaveProperty("reviewRequested");

    await handlePullRequestLabeled(event("labeled"));
    expect(await metadata(f.link.id)).toMatchObject({ reviewRequested: true });

    await handlePullRequestLabeled(event("unlabeled"));
    const done = await metadata(f.link.id);
    expect(done.reviewRequested).toBe(false);
    expect(Date.parse(done.reviewDoneAt)).not.toBeNaN();
  });

  it("webhooks: a reopen opens the link again and clears the run", async () => {
    const f = await fixture();
    await db
      .update(schema.externalLinkTable)
      .set({
        metadata: JSON.stringify({ state: "closed", reviewRequested: true }),
      })
      .where(eq(schema.externalLinkTable.id, f.link.id));
    await handlePullRequestOpened({
      action: "reopened",
      pull_request: {
        ...pull(),
        title: "x",
        body: null,
        html_url: "https://github.com/acme/repo/pull/7",
        draft: false,
        user: null,
      } as never,
      installation: { id: 1 },
      repository: REPO,
    });
    expect(await metadata(f.link.id)).toMatchObject({
      state: "open",
      reviewRequested: false,
      fromFork: false,
    });
  });
});
