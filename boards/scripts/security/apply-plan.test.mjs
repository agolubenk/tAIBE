import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "../..");
const script = path.join(root, "deploy/vps/seed/apply-plan.mjs");
const planCard = {
  key: "HRH-001",
  title: "`ci-frontend` на main красный с 07.10",
  status: "to-do",
  priority: "medium",
  description:
    "Циклы madge до тестов и сборки, фронтенд-гейт — локально. Кандидат в перманентный «фокус». Источник: `supertick-eval/ALL-TASKS-2026-10-29.md`.",
};

async function withBoard(handler, fn) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://board.test");
    handler(req, res, url);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function runBoard(base, args = []) {
  const child = spawn(process.execPath, [script, ...args], {
    env: {
      ...process.env,
      T_BOARDS_URL: base,
      T_BOARDS_API_KEY: "test-key",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return new Promise((resolve) => {
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function boardRoutes({
  status,
  meta429 = 0,
  metaStatus = 200,
  retryAfter = "1",
}) {
  let metaRequests = 0;
  const requests = [];
  const handler = (req, res, url) => {
    requests.push({ method: req.method, path: url.pathname });
    if (req.method === "GET" && url.pathname === "/api/workspace") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: "ws1", slug: "hr-helper-lavaeon" }]));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/project") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: "p1", slug: "hrh", name: "HRH" }]));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/task/tasks/p1") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            columns: [{ tasks: [{ id: "t1", status, title: planCard.title }] }],
            plannedTasks: [],
          },
          pagination: { totalPages: 1 },
        }),
      );
      return;
    }
    if (
      req.method === "GET" &&
      url.pathname === "/api/forest/ws1/cards/t1/meta"
    ) {
      metaRequests++;
      if (metaRequests <= meta429) {
        res.writeHead(429, {
          "content-type": "application/json",
          "retry-after": retryAfter,
        });
        res.end(JSON.stringify({ message: "Too many requests" }));
        return;
      }
      res.writeHead(metaStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ backlogId: planCard.key }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/task/t1") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ description: planCard.description }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/task/p1") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "new" }));
      return;
    }
    if (req.method === "PUT") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "Not found", path: url.pathname }));
  };
  return { handler, requests, metaCount: () => metaRequests };
}

test("apply-plan leaves a status moved on the board alone", async () => {
  const board = boardRoutes({ status: "in-progress" });
  await withBoard(board.handler, async (base) => {
    const result = await runBoard(base, [
      "--apply",
      "--product",
      "hr-helper-lavaeon",
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /HRH-001.*статус.*не трогаю/);
    assert.ok(
      board.requests.every(
        (request) => !request.path.startsWith("/api/task/status/"),
      ),
      JSON.stringify(board.requests),
    );
  });
});

test("apply-plan waits out a 429 on a card metadata read", async () => {
  const board = boardRoutes({ status: "in-progress", meta429: 1 });
  await withBoard(board.handler, async (base) => {
    const started = Date.now();
    const result = await runBoard(base, ["--product", "hr-helper-lavaeon"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(board.metaCount(), 2);
    assert.match(result.stdout, /429/);
    assert.ok(
      Date.now() - started >= 900,
      "пауза по Retry-After соблюдена",
    );
  });
});

test("apply-plan stops instead of retrying a Retry-After beyond a minute", async () => {
  const board = boardRoutes({
    status: "in-progress",
    meta429: 5,
    retryAfter: "3600",
  });
  await withBoard(board.handler, async (base) => {
    const result = await runBoard(base, ["--product", "hr-helper-lavaeon"]);
    assert.notEqual(result.code, 0);
    assert.equal(board.metaCount(), 1);
    assert.match(result.stderr, /сервер просит подождать 3600 с/);
  });
});

test("apply-plan creates nothing in a project with an unread card", async () => {
  const board = boardRoutes({ status: "in-progress", metaStatus: 500 });
  await withBoard(board.handler, async (base) => {
    const result = await runBoard(base, [
      "--apply",
      "--product",
      "hr-helper-lavaeon",
    ]);
    assert.deepEqual(
      board.requests.filter((request) => request.method !== "GET"),
      [],
    );
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /HRH-001: не прочитаны поля карточек/);
  });
});
