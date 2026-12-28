import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { resetEmbedQueueForTests } from "../../apps/api/src/notebook/embed/embed-queue";
import { clearVectorCacheForTests } from "../../apps/api/src/notebook/search/vector-index";
import { syncNotebookCards } from "../../apps/api/src/scheduler/notebook-card-sync";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { createForest } from "./helpers/forest";

// Synthetic repo, PR and page only; GitHub and the network are mocked.
const mocks = vi.hoisted(() => ({
  verify: vi.fn(),
  pullsGet: vi.fn(),
  listComments: vi.fn(),
  page: vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(),
}));
vi.mock(
  "../../apps/api/src/plugins/github/utils/github-app",
  async (original) => ({
    ...(await original<
      typeof import("../../apps/api/src/plugins/github/utils/github-app")
    >()),
    getVerifiedInstallationOctokit: mocks.verify,
  }),
);
vi.mock("../../apps/api/src/import/destination-fetch", async (original) => ({
  ...(await original<
    typeof import("../../apps/api/src/import/destination-fetch")
  >()),
  publicDestinationFetch: mocks.page,
}));

const PR_URL = "https://github.com/example/repo/pull/7";
// A public IP literal: the destination check needs no DNS.
const PAGE_URL = "https://93.184.216.34/lease";

function pullRequest(body: string) {
  return {
    data: {
      title: "Аренда карточек",
      body,
      state: "open",
      merged: false,
      draft: false,
      html_url: PR_URL,
      user: { login: "ann" },
      base: { ref: "main" },
      head: { ref: "feat/lease" },
      comments: 1,
    },
  };
}

// A one-page PDF with a Helvetica text run and a document title.
function leasePdfBytes(text: string) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
  ];
  const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
  objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  objects.push("<< /Title (Lease Policy) >>");
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${objects.length} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

async function notebook() {
  const forest = await createForest();
  const path = (rest: string) => `/notebook/${forest.workspace.id}${rest}`;
  const owner = (method: string, rest: string, body?: unknown) =>
    forest.ownerApi(method, path(rest), body);
  const search = async (query: string) =>
    (await owner("POST", "/search", { query, mode: "keyword" })).body
      .results as { source: { kind: string; ref: string } }[];
  return { ...forest, path, owner, search };
}

async function linkRepo(projectId: string, verifiedByUserId: string) {
  await db.insert(schema.integrationTable).values({
    projectId,
    type: "github",
    isActive: true,
    config: JSON.stringify({
      repositoryOwner: "Example",
      repositoryName: "Repo",
      installationId: 1,
      repositoryId: 2,
      verifiedGithubAccountId: "3",
      verifiedByUserId,
    }),
  });
}

async function addMember(workspaceId: string, restricted: boolean) {
  const [user] = await db
    .insert(schema.userTable)
    .values({
      id: `user-${randomUUID()}`,
      email: `${randomUUID()}@example.com`,
      emailVerified: true,
      name: "Member",
    })
    .returning();
  if (!user) throw new Error("user not created");
  await db.insert(schema.workspaceUserTable).values({
    workspaceId,
    userId: user.id,
    role: "member",
    joinedAt: new Date(),
  });
  if (restricted) {
    await db.insert(schema.workspaceMemberAccessTable).values({
      workspaceId,
      userId: user.id,
      projectAccess: "selected",
    });
  }
  return user;
}

describe("API integration: notebook PR and link sources", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    clearVectorCacheForTests();
    mocks.pullsGet.mockReset();
    mocks.listComments.mockReset().mockResolvedValue({
      data: [
        {
          body: "Fencing проверен на стенде.",
          created_at: "2026-10-30T06:52:00Z",
          user: { login: "bob" },
        },
      ],
    });
    mocks.verify.mockReset().mockResolvedValue({
      rest: {
        pulls: { get: mocks.pullsGet },
        issues: { listComments: mocks.listComments },
      },
    });
    mocks.page.mockReset();
  });
  afterEach(resetEmbedQueueForTests);

  it("adds a PR, finds it by search and refreshes its text in place", async () => {
    const nb = await notebook();
    await linkRepo(nb.project.id, nb.ownerId);
    mocks.pullsGet.mockResolvedValue(pullRequest("Аренда истекает через час."));

    const added = await nb.owner("POST", "/sources/github-pr", { url: PR_URL });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({
      kind: "github-pr",
      ref: "example/repo#7",
      title: "example/repo#7 Аренда карточек",
      changed: true,
    });
    expect(added.body.chunks).toBeGreaterThan(0);
    expect(mocks.verify).toHaveBeenCalledWith(
      expect.objectContaining({ repositoryId: 2, installationId: 1 }),
      true,
    );
    expect(mocks.pullsGet).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "Example",
        repo: "Repo",
        pull_number: 7,
      }),
    );
    expect((await nb.search("fencing"))[0]?.source).toMatchObject({
      kind: "github-pr",
      ref: "example/repo#7",
    });

    const again = await nb.owner("POST", "/sources/github-pr", {
      url: "Example/Repo#7",
    });
    expect(again.body).toMatchObject({ ref: "example/repo#7", changed: false });

    mocks.pullsGet.mockResolvedValue(
      pullRequest("Рубка переносится на пятницу."),
    );
    mocks.listComments.mockResolvedValue({ data: [] });
    const refreshed = await nb.owner("POST", "/sources/github-pr", {
      url: "example/repo#7",
    });
    expect(refreshed.body).toMatchObject({ changed: true });
    expect(await nb.search("fencing")).toEqual([]);
    expect((await nb.search("пятницу"))[0]?.source.ref).toBe("example/repo#7");
    const sources = (await nb.owner("GET", "/sources")).body.sources;
    expect(
      sources.filter((s: { kind: string }) => s.kind === "github-pr"),
    ).toHaveLength(1);
  });

  it("refuses a PR with a 4xx when the repo is not linked to a project every member may open", async () => {
    const nb = await notebook();
    const notLinked = await nb.owner("POST", "/sources/github-pr", {
      url: PR_URL,
    });
    expect(notLinked.status).toBe(422);
    expect(notLinked.body.code).toBe("PR_REPO_NOT_LINKED");

    await db.insert(schema.integrationTable).values({
      projectId: nb.project.id,
      type: "github",
      isActive: true,
      config: JSON.stringify({
        repositoryOwner: "example",
        repositoryName: "repo",
        installationId: 1,
      }),
    });
    const unverified = await nb.owner("POST", "/sources/github-pr", {
      url: PR_URL,
    });
    expect(unverified.body.code).toBe("PR_REPO_NOT_LINKED");
    expect(mocks.verify).not.toHaveBeenCalled();

    const other = await notebook();
    await linkRepo(other.project.id, other.ownerId);
    await addMember(other.workspace.id, true);
    const restricted = await other.owner("POST", "/sources/github-pr", {
      url: PR_URL,
    });
    expect(restricted.status).toBe(422);
    expect(restricted.body.code).toBe("PR_REPO_NOT_LINKED");

    const invalid = await other.owner("POST", "/sources/github-pr", {
      url: "https://github.com/example/repo/issues/7",
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe("PR_INVALID_URL");
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it("drops a stored PR once its project is no longer open to every member", async () => {
    const nb = await notebook();
    await linkRepo(nb.project.id, nb.ownerId);
    mocks.pullsGet.mockResolvedValue(pullRequest("Аренда истекает через час."));
    await nb.owner("POST", "/sources/github-pr", { url: PR_URL });

    await syncNotebookCards();
    expect((await nb.search("fencing"))[0]?.source.ref).toBe("example/repo#7");

    await addMember(nb.workspace.id, true);
    await syncNotebookCards();
    expect(await nb.search("fencing")).toEqual([]);
  });

  it("answers a missing PR or a missing GitHub App without a 500", async () => {
    const nb = await notebook();
    await linkRepo(nb.project.id, nb.ownerId);

    mocks.pullsGet.mockRejectedValue(
      Object.assign(new Error("Not Found"), { status: 404 }),
    );
    const missing = await nb.owner("POST", "/sources/github-pr", {
      url: PR_URL,
    });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("PR_NOT_FOUND");

    mocks.pullsGet.mockRejectedValue(
      Object.assign(new Error("Resource not accessible by integration"), {
        status: 403,
      }),
    );
    const denied = await nb.owner("POST", "/sources/github-pr", {
      url: PR_URL,
    });
    expect([denied.status, denied.body.code]).toEqual([
      422,
      "GITHUB_NO_ACCESS",
    ]);

    mocks.pullsGet.mockRejectedValue(new Error("socket hang up"));
    const down = await nb.owner("POST", "/sources/github-pr", { url: PR_URL });
    expect([down.status, down.body.code]).toEqual([502, "GITHUB_UNAVAILABLE"]);

    mocks.verify.mockRejectedValue(new Error("GitHub App not configured"));
    const noApp = await nb.owner("POST", "/sources/github-pr", { url: PR_URL });
    expect(noApp.status).toBe(503);
    expect(noApp.body.code).toBe("GITHUB_APP_NOT_CONFIGURED");
  });

  it("adds a page by its link, refreshes it, and refuses private and plain-http links", async () => {
    const nb = await notebook();
    mocks.page.mockImplementation(
      async () =>
        new Response(
          "<title>Аренда</title><h2>Срок</h2><p>Аренда истекает через час, fencing держит.</p><script>secret()</script>",
          { headers: { "content-type": "text/html; charset=utf-8" } },
        ),
    );

    const added = await nb.owner("POST", "/sources/link", {
      url: `${PAGE_URL}#top`,
    });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({
      kind: "link",
      ref: PAGE_URL,
      title: "Аренда",
      changed: true,
    });
    expect((await nb.search("fencing"))[0]?.source).toMatchObject({
      kind: "link",
      ref: PAGE_URL,
    });
    expect(await nb.search("secret")).toEqual([]);
    expect(
      (await nb.owner("POST", "/sources/link", { url: PAGE_URL })).body.changed,
    ).toBe(false);

    mocks.page.mockImplementationOnce(
      async () =>
        new Response("# Аренда\n\nПродлена до пятницы.", {
          headers: { "content-type": "text/markdown" },
        }),
    );
    const refreshed = await nb.owner("POST", "/sources/link", {
      url: PAGE_URL,
    });
    expect(refreshed.body).toMatchObject({ ref: PAGE_URL, changed: true });
    expect(await nb.search("fencing")).toEqual([]);
    expect((await nb.search("пятницы"))[0]?.source.ref).toBe(PAGE_URL);

    mocks.page.mockImplementationOnce(
      async () =>
        new Response("## a\n\nb\n\n".repeat(2001), {
          headers: { "content-type": "text/plain" },
        }),
    );
    const flood = await nb.owner("POST", "/sources/link", { url: PAGE_URL });
    expect([flood.status, flood.body.code]).toEqual([
      413,
      "SOURCE_TOO_MANY_CHUNKS",
    ]);
    expect((await nb.search("пятницы"))[0]?.source.ref).toBe(PAGE_URL);

    for (const [url, status, code] of [
      ["https://127.0.0.1/admin", 422, "LINK_UNREACHABLE"],
      ["https://localhost:5432/", 422, "LINK_UNREACHABLE"],
      ["http://93.184.216.34/lease", 400, "LINK_NOT_HTTPS"],
    ] as const) {
      const refused = await nb.owner("POST", "/sources/link", { url });
      expect([refused.status, refused.body.code]).toEqual([status, code]);
    }
    // Add, unchanged, refresh and flood; the refused links send nothing.
    expect(mocks.page).toHaveBeenCalledTimes(4);

    mocks.page.mockResolvedValue(
      new Response("%PDF-1.7", {
        headers: { "content-type": "application/pdf" },
      }),
    );
    const broken = await nb.owner("POST", "/sources/link", { url: PAGE_URL });
    expect([broken.status, broken.body.code]).toEqual([
      422,
      "LINK_PDF_INVALID",
    ]);

    const pdfUrl = "https://93.184.216.34/lease.pdf";
    mocks.page.mockResolvedValue(
      new Response(leasePdfBytes("Lease expires in one hour, fencing held."), {
        headers: { "content-type": "application/pdf" },
      }),
    );
    const pdf = await nb.owner("POST", "/sources/link", { url: pdfUrl });
    expect(pdf.status).toBe(200);
    expect(pdf.body).toMatchObject({
      kind: "link",
      ref: pdfUrl,
      title: "Lease Policy",
      changed: true,
    });
    expect((await nb.search("fencing"))[0]?.source.ref).toBe(pdfUrl);
    const hybrid = await nb.owner("POST", "/search", {
      query: "fencing",
      mode: "hybrid",
    });
    expect(hybrid.status).toBe(200);
    expect(hybrid.body.results[0]?.source.ref).toBe(pdfUrl);
  });

  // TB-115: «Источники» show who added a link or a PR; a refresh keeps the
  // first author, a synced or older source has none.
  it("keeps who added a link or a PR: an agent by its session, a member by name", async () => {
    const nb = await notebook();
    mocks.page.mockImplementation(
      async () =>
        new Response("<title>Аренда</title><p>Аренда истекает через час.</p>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );
    const byAgent = await nb.agentApi(
      "POST",
      nb.path("/sources/link"),
      { url: PAGE_URL },
      {},
      "r.ai5m",
    );
    expect(byAgent.status).toBe(200);
    mocks.page.mockImplementationOnce(
      async () =>
        new Response("# Аренда\n\nПродлена до пятницы.", {
          headers: { "content-type": "text/markdown" },
        }),
    );
    const refreshed = await nb.owner("POST", "/sources/link", {
      url: PAGE_URL,
    });
    expect(refreshed.body.changed).toBe(true);

    await linkRepo(nb.project.id, nb.ownerId);
    mocks.pullsGet.mockResolvedValue(pullRequest("Аренда истекает через час."));
    expect(
      (await nb.owner("POST", "/sources/github-pr", { url: PR_URL })).status,
    ).toBe(200);
    await db.insert(schema.notebookSourceTable).values({
      workspaceId: nb.workspace.id,
      kind: "link",
      ref: "https://93.184.216.34/old",
      title: "Старая",
      contentSha256: "0".repeat(64),
      chars: 0,
    });

    const [ownerRow] = await db
      .select({ name: schema.userTable.name })
      .from(schema.userTable)
      .where(eq(schema.userTable.id, nb.ownerId));
    const listed = (await nb.owner("GET", "/sources")).body.sources as {
      ref: string;
      addedByKind: string | null;
      addedBy: string | null;
    }[];
    const author = (ref: string) => {
      const row = listed.find((source) => source.ref === ref);
      return row && { kind: row.addedByKind, name: row.addedBy };
    };
    expect(author(PAGE_URL)).toEqual({ kind: "agent", name: "r.ai5m" });
    expect(author("example/repo#7")).toEqual({
      kind: "person",
      name: ownerRow?.name,
    });
    expect(author("https://93.184.216.34/old")).toEqual({
      kind: null,
      name: null,
    });
  });

  it("stores a token with no agent name and no session label as a nameless agent", async () => {
    // Such a token is named by its internal id (key:<id>; forest/actor.ts),
    // which means nothing to a member: the id stays in the journal only.
    const nb = await notebook();
    mocks.page.mockImplementation(
      async () =>
        new Response("<title>Аренда</title><p>Аренда истекает через час.</p>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );
    const added = await nb.agentApi("POST", nb.path("/sources/link"), {
      url: PAGE_URL,
    });
    expect(added.status).toBe(200);

    const listed = await nb.owner("GET", "/sources");
    const source = (
      listed.body.sources as {
        ref: string;
        addedByKind: string | null;
        addedBy: string | null;
      }[]
    ).find((row) => row.ref === PAGE_URL);
    expect(
      source && { kind: source.addedByKind, name: source.addedBy },
    ).toEqual({ kind: "agent", name: null });
    expect(JSON.stringify(listed.body)).not.toContain("key:");
  });

  it("stores a member without a name as a nameless person, never their email", async () => {
    // The member's actor name falls back to the email (forest/actor.ts);
    // GET /sources shows the author to every member and agent.
    const nb = await notebook();
    const member = await addMember(nb.workspace.id, false);
    await db
      .update(schema.workspaceUserTable)
      .set({ role: "admin" })
      .where(eq(schema.workspaceUserTable.userId, member.id));
    const [nameless] = await db
      .update(schema.userTable)
      .set({ name: "  " })
      .where(eq(schema.userTable.id, member.id))
      .returning();
    if (!nameless) throw new Error("user not updated");
    await linkRepo(nb.project.id, nb.ownerId);
    mocks.pullsGet.mockResolvedValue(pullRequest("Аренда истекает через час."));
    mockAuthenticatedSession(nameless);
    const { app } = createApp();
    const added = await app.request(`/api${nb.path("/sources/github-pr")}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: PR_URL }),
    });
    expect(added.status).toBe(200);

    const listed = await nb.owner("GET", "/sources");
    const source = (
      listed.body.sources as {
        ref: string;
        addedByKind: string | null;
        addedBy: string | null;
      }[]
    ).find((row) => row.ref === "example/repo#7");
    expect(
      source && { kind: source.addedByKind, name: source.addedBy },
    ).toEqual({ kind: "person", name: null });
    expect(JSON.stringify(listed.body)).not.toContain(member.email);
  });

  it("needs manage_settings to add a link or a PR", async () => {
    const nb = await notebook();
    const member = await addMember(nb.workspace.id, false);
    mockAuthenticatedSession(member);
    const { app } = createApp();
    for (const [rest, url] of [
      ["/sources/link", PAGE_URL],
      ["/sources/github-pr", PR_URL],
    ]) {
      const denied = await app.request(`/api${nb.path(rest ?? "")}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url }),
      });
      expect(denied.status).toBe(403);
    }
    expect(mocks.page).not.toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
  });
});
