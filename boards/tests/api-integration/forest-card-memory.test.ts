import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { resetTestDatabase } from "./helpers/database";
import { createForest, relate } from "./helpers/forest";

// TB-113: card memory through the Mac proxy's exact key search. One loopback
// server stands in for the memory proxy (/api/card-memory) and the owner
// queue (/api/oq/v1/db/items/<id>); nothing real is asked. TB-58: the API
// sends the workspace's claude-mem project roots, and a workspace without
// them asks nothing.
const QUEUE_ITEM = "d-tb113-mem-1311";
// An existing item of the other product (Control lens on 20290bce9).
const FOREIGN_ITEM = "d-lavaeon-1311";
const ENV_KEYS = [
  "CLAUDE_MEM_WORKER_HOST",
  "CLAUDE_MEM_WORKER_PORT",
  "OQ_URL",
  "OQ_TOKEN_FILE",
  "OQ_TOKEN_NAME",
  "OQ_WORKSPACE_PRODUCTS",
  "CLAUDE_MEM_PROJECTS",
] as const;

let server: Server;
let port: number;
let dir: string;
const asked: string[][] = [];
// The project parameters of each proxy request, in the order of asked.
const askedProjects: string[][] = [];
const queueAsked: string[] = [];
// When set, every newest line carries this title instead of "About <key>".
let secretTitle: string | null = null;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/api/card-memory") {
      const keys = url.searchParams.getAll("key");
      asked.push(keys);
      askedProjects.push(url.searchParams.getAll("project"));
      res.end(
        JSON.stringify({
          keys: keys.map((key) => ({
            key,
            matchedOn: key.includes("-")
              ? key === QUEUE_ITEM
                ? "queue"
                : "key"
              : "id",
            count: 2,
            capped: false,
            latest: [
              {
                id: 1,
                title: secretTitle ?? `About ${key}`,
                project: "t-boards",
                createdAt: "2026-11-13T10:00:00.000Z",
              },
            ],
          })),
        }),
      );
      return;
    }
    const item = /^\/api\/oq\/v1\/db\/items\/(.+)$/.exec(url.pathname);
    if (item?.[1]) {
      const id = decodeURIComponent(item[1]);
      queueAsked.push(id);
      if (id === QUEUE_ITEM || id === FOREIGN_ITEM) {
        const product = id === QUEUE_ITEM ? "taibe" : "hr-helper";
        res.end(
          JSON.stringify({ id, data: {}, version: 1, updatedAt: 1, product }),
        );
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not found" }));
      }
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as AddressInfo).port;
  dir = mkdtempSync(join(tmpdir(), "tb-card-memory-int-"));
  writeFileSync(
    join(dir, "oq_token"),
    "synthetic-queue-token-for-tests-only\n",
  );
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  // Read once, when the first request makes the process's memory finder.
  process.env.CLAUDE_MEM_WORKER_HOST = "127.0.0.1";
  process.env.CLAUDE_MEM_WORKER_PORT = String(port);
});

afterAll(async () => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(dir, { recursive: true, force: true });
  await new Promise((done) => server.close(() => done(undefined)));
});

// CLAUDE_MEM_PROJECTS is read on every request.
function memoryProjects(...pairs: [string, string][]) {
  process.env.CLAUDE_MEM_PROJECTS = pairs
    .map(([workspaceId, roots]) => `${workspaceId}=${roots}`)
    .join(",");
}

function linkQueue(workspaceId: string) {
  process.env.OQ_URL = `http://127.0.0.1:${port}`;
  process.env.OQ_TOKEN_FILE = join(dir, "oq_token");
  process.env.OQ_TOKEN_NAME = "t-boards";
  process.env.OQ_WORKSPACE_PRODUCTS = `${workspaceId}=taibe`;
}

async function numberedCard(projectId: string, slug: string, number: number) {
  await db
    .update(schema.projectTable)
    .set({ slug })
    .where(eq(schema.projectTable.id, projectId));
  const [task] = await db
    .insert(schema.taskTable)
    .values({ projectId, title: "Remember me", status: "to-do", number })
    .returning();
  if (!task) throw new Error("fixture");
  return task;
}

describe("API integration: card memory (TB-113)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    asked.length = 0;
    askedProjects.length = 0;
    queueAsked.length = 0;
    secretTitle = null;
  });

  afterEach(() => {
    delete process.env.OQ_URL;
    delete process.env.OQ_WORKSPACE_PRODUCTS;
    delete process.env.CLAUDE_MEM_PROJECTS;
  });

  it("searches a card by its id and board key", async () => {
    const forest = await createForest();
    memoryProjects([forest.workspace.id, "tAIBE"]);
    const card = await numberedCard(forest.project.id, "mema", 7);

    const res = await forest.agent(`/cards/${card.id}/memory`);
    expect(res.status).toBe(200);
    expect(asked).toEqual([[card.id, "MEMA-7"]]);
    expect(askedProjects).toEqual([["tAIBE"]]);
    expect(res.body).toMatchObject({
      available: true,
      reason: null,
      stale: false,
      keys: [
        { key: card.id, matchedOn: "id", count: 2 },
        {
          key: "MEMA-7",
          matchedOn: "key",
          latest: [{ title: "About MEMA-7" }],
        },
      ],
    });
  });

  // TB-192, TB-143 decision (a): a caller with a token feeds a model and reads
  // the titles masked; the web app's cookie session reads them as stored.
  it("masks secrets in titles for an agent's key on both routes, not for the web app", async () => {
    const forest = await createForest();
    memoryProjects([forest.workspace.id, "tAIBE"]);
    const card = await numberedCard(forest.project.id, "memc", 5);
    const key = `tbk_${"a1B2c3D4".repeat(4)}`;
    const github = `ghp_${"Q1w2E3r4".repeat(5)}`;
    secretTitle = `rotated ${key} pushed with ${github}`;

    for (const path of [
      `/cards/${card.id}/memory`,
      "/memory?ticketKey=MEMC-5",
    ]) {
      const agent = await forest.agent(path);
      expect(agent.status, path).toBe(200);
      expect(agent.body.keys[0].latest[0].title, path).toBe(
        "rotated [REDACTED:api_key] pushed with [REDACTED:api_key]",
      );
      expect(JSON.stringify(agent.body), path).not.toContain(key);
      expect(JSON.stringify(agent.body), path).not.toContain(github);
    }

    const owner = await forest.owner(`/cards/${card.id}/memory`);
    expect(owner.status).toBe(200);
    expect(owner.body.keys[0].latest[0].title).toBe(secretTitle);
  });

  it("finds the same card by its key in this workspace only", async () => {
    const forest = await createForest();
    const other = await createForest();
    memoryProjects([forest.workspace.id, "tAIBE"], [other.workspace.id, "HR"]);
    const card = await numberedCard(forest.project.id, "memb", 3);

    const mine = await forest.agent("/memory?ticketKey=MEMB-3");
    expect(mine.status).toBe(200);
    expect(mine.body.keys.map((k: { key: string }) => k.key)).toEqual([
      card.id,
      "MEMB-3",
    ]);
    // The key is read in capitals, as the board shows it.
    const lower = await forest.agent("/memory?ticketKey=memb-3");
    expect(lower.status).toBe(200);

    asked.length = 0;
    const theirs = await other.agent("/memory?ticketKey=MEMB-3");
    expect(theirs.status).toBe(404);
    expect(asked).toEqual([]);
  });

  it("searches by a queue item only when it exists, is of this product and the workspace is linked", async () => {
    const forest = await createForest();

    memoryProjects([forest.workspace.id, "tAIBE"]);
    const unlinked = await forest.agent(`/memory?queueItemId=${QUEUE_ITEM}`);
    expect(unlinked.status).toBe(503);

    linkQueue(forest.workspace.id);
    const found = await forest.agent(`/memory?queueItemId=${QUEUE_ITEM}`);
    expect(found.status).toBe(200);
    expect(found.body.keys).toMatchObject([
      { key: QUEUE_ITEM, matchedOn: "queue" },
    ]);

    const unknown = await forest.agent("/memory?queueItemId=d-unknown-1311");
    expect(unknown.status).toBe(404);
    const foreign = await forest.agent(`/memory?queueItemId=${FOREIGN_ITEM}`);
    expect(foreign.status).toBe(404);
    expect(queueAsked).toEqual([QUEUE_ITEM, "d-unknown-1311", FOREIGN_ITEM]);
    expect(asked).toEqual([[QUEUE_ITEM]]);
    expect(askedProjects).toEqual([["tAIBE"]]);
  });

  // TB-58 (R-002): the proxy counts and shows only the roots it is sent, and
  // their worktrees; each workspace sends its own roots.
  it("sends each workspace's own claude-mem project roots, and no answer is shared", async () => {
    const forest = await createForest();
    const other = await createForest();
    memoryProjects(
      [forest.workspace.id, "tAIBE|tAIBE-lab"],
      [other.workspace.id, "HR_Helper-v2"],
    );
    const mine = await numberedCard(forest.project.id, "memd", 4);
    const theirs = await numberedCard(other.project.id, "memd", 4);

    expect((await forest.agent(`/cards/${mine.id}/memory`)).status).toBe(200);
    expect((await other.agent(`/cards/${theirs.id}/memory`)).status).toBe(200);
    expect(asked).toEqual([
      [mine.id, "MEMD-4"],
      [theirs.id, "MEMD-4"],
    ]);
    expect(askedProjects).toEqual([["tAIBE", "tAIBE-lab"], ["HR_Helper-v2"]]);
  });

  it("answers no-product-map and asks nobody for a workspace without its claude-mem projects", async () => {
    const forest = await createForest();
    const other = await createForest();
    // Only another workspace is on the map, and this one's entry is malformed.
    memoryProjects([other.workspace.id, "tAIBE"], [forest.workspace.id, "a/b"]);
    linkQueue(forest.workspace.id);
    const card = await numberedCard(forest.project.id, "meme", 9);

    for (const path of [
      `/cards/${card.id}/memory`,
      "/memory?ticketKey=MEME-9",
      `/memory?queueItemId=${QUEUE_ITEM}`,
    ]) {
      const res = await forest.agent(path);
      expect(res.status, path).toBe(200);
      expect(res.body, path).toEqual({
        available: false,
        reason: "no-product-map",
        stale: false,
        fetchedAt: null,
        keys: [],
      });
    }
    expect(asked).toEqual([]);
  });

  it("refuses none, both or a malformed key before asking anyone", async () => {
    const forest = await createForest();
    linkQueue(forest.workspace.id);
    for (const query of [
      "",
      `?ticketKey=MEMB-3&queueItemId=${QUEUE_ITEM}`,
      "?queueItemId=Not%20An%20Id",
      // Control lens on 20290bce9: a key outside the board-key form would be
      // answered as a card without memory; it is refused instead.
      "?ticketKey=free%20text",
      "?ticketKey=HR-OPS-1",
      "?ticketKey=ABCDEFGHIJK-1",
    ]) {
      const res = await forest.agent(`/memory${query}`);
      expect(res.status, query).toBe(400);
    }
    expect(asked).toEqual([]);
    expect(queueAsked).toEqual([]);
  });

  // TB-113, C-3: the same exact-key memory over a tree and over a sector's
  // trees, one card at a time, cards with memory only.
  it("summarizes a tree's memory and a sector's trees", async () => {
    const forest = await createForest();
    memoryProjects([forest.workspace.id, "tAIBE"]);
    const root = await numberedCard(forest.project.id, "memg", 1);
    const child = await numberedCard(forest.project.id, "memg", 2);
    await relate(root.id, child.id, "subtask");
    const [sector] = await db
      .insert(schema.sectorTable)
      .values({
        workspaceId: forest.workspace.id,
        name: "Sector",
        detectedBy: "links-v1",
        signature: "memory-summary-test",
      })
      .returning();
    if (!sector) throw new Error("fixture");
    await db
      .insert(schema.sectorTreeTable)
      .values({ sectorId: sector.id, taskId: root.id });

    const tree = await forest.agent(`/memory/summary?treeId=${root.id}`);
    expect(tree.status).toBe(200);
    expect(tree.body).toMatchObject({
      available: true,
      treeId: root.id,
      sectorId: null,
      truncated: false,
      pending: 0,
    });
    expect(tree.body.cards).toHaveLength(2);
    expect(
      tree.body.cards.map(
        (card: { taskId: string; number: number; count: number }) => [
          card.taskId,
          card.number,
          card.count,
        ],
      ),
    ).toEqual(
      expect.arrayContaining([
        [child.id, 2, 4],
        [root.id, 1, 4],
      ]),
    );
    expect([...asked].sort()).toEqual(
      [
        [child.id, "MEMG-2"],
        [root.id, "MEMG-1"],
      ].sort(),
    );

    const viaSector = await forest.agent(
      `/memory/summary?sectorId=${sector.id}`,
    );
    expect(viaSector.status).toBe(200);
    expect(viaSector.body).toMatchObject({
      sectorId: sector.id,
      treeId: null,
    });
    expect(
      viaSector.body.cards
        .map((card: { taskId: string }) => card.taskId)
        .sort(),
    ).toEqual([root.id, child.id].sort());

    expect((await forest.agent("/memory/summary")).status).toBe(400);
    expect(
      (
        await forest.agent(
          `/memory/summary?treeId=${root.id}&sectorId=${sector.id}`,
        )
      ).status,
    ).toBe(400);
    expect((await forest.agent("/memory/summary?sectorId=nope")).status).toBe(
      404,
    );
  });
});
