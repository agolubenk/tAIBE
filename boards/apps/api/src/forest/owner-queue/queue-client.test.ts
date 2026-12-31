import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  httpQueueClient,
  QueueConflict,
  QueueRejected,
  QueueThrottled,
} from "./queue-client";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

function client() {
  const dir = mkdtempSync(join(tmpdir(), "oq-"));
  const tokenFile = join(dir, "oq_token");
  writeFileSync(tokenFile, "test-token");
  return httpQueueClient({
    url: "https://ops.test",
    publicUrl: "https://queue.hrhelper.space",
    tokenFile,
    tokenName: "token:t-boards",
    products: new Map([["ws1", "hr-helper"]]),
    plan: { products: new Map([["ws1", "hr-helper"]]) },
  });
}

function respondText(status: number, body: string) {
  globalThis.fetch = vi.fn(
    async () =>
      new Response(body, {
        status,
        headers: { "Content-Type": "application/json" },
      }),
  ) as typeof fetch;
}

function respond(status: number, body: unknown) {
  respondText(status, JSON.stringify(body));
}

// The reads TB-355 broke: a body that did not parse came back as an empty
// answer — [] history, a doc without version, an empty list.
const reads = (c: ReturnType<typeof client>) =>
  [
    ["get", () => c.get("items", "d-tba-x")],
    ["history", () => c.history("items", "d-tba-x")],
    ["list", () => c.list("items", 0)],
    ["files", () => c.files("d-tba-x")],
  ] as const;

describe("httpQueueClient reads a broken success as a failure (TB-355)", () => {
  it("200 with a cut body fails for get, history, list and files", async () => {
    for (const [name, read] of reads(client())) {
      respondText(200, '{"events":[{"at":1');
      const error = await read().catch((e: unknown) => e);
      expect(error, name).toBeInstanceOf(Error);
    }
  });

  it("200 with a body that never finishes arriving fails", async () => {
    for (const [name, read] of reads(client())) {
      globalThis.fetch = vi.fn(async () => {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"docs":['));
            controller.error(new Error("aborted"));
          },
        });
        return new Response(body, { status: 200 });
      }) as typeof fetch;
      const error = await read().catch((e: unknown) => e);
      expect(error, name).toBeInstanceOf(Error);
    }
  });

  it("200 without the expected field fails too", async () => {
    for (const [name, read] of reads(client())) {
      respond(200, {});
      const error = await read().catch((e: unknown) => e);
      expect(error, name).toBeInstanceOf(Error);
    }
  });

  it("200 with a doc that has no version fails", async () => {
    respond(200, { id: "d-tba-x", data: {} });
    await expect(client().get("items", "d-tba-x")).rejects.toBeInstanceOf(
      Error,
    );
  });

  it("a readable success still works", async () => {
    respond(200, {
      id: "d-tba-x",
      data: { title: "x" },
      version: 2,
      updatedAt: 1,
    });
    const doc = await client().get("items", "d-tba-x");
    expect(doc?.version).toBe(2);
    respond(200, { events: [{ at: 1, actor: "token:x", action: "patch" }] });
    expect(await client().history("items", "d-tba-x")).toHaveLength(1);
    respond(200, { docs: [], truncated: false });
    await expect(client().list("items", 0)).resolves.toMatchObject({
      docs: [],
    });
    respond(200, { files: [] });
    await expect(client().files("d-tba-x")).resolves.toEqual([]);
  });
});

describe("httpQueueClient error answers keep their classes (TB-355)", () => {
  it("404 on a read is none", async () => {
    respond(404, { error: "Нет такого документа" });
    expect(await client().get("items", "d-tba-x")).toBeNull();
  });

  it("409 with a non-JSON body is still a version conflict", async () => {
    respondText(409, "conflict");
    await expect(
      client().put("items", "d-tba-x", {}, 0),
    ).rejects.toBeInstanceOf(QueueConflict);
  });

  it("400 and 422 with a non-JSON body are still refusals", async () => {
    for (const status of [400, 422]) {
      respondText(status, "bad");
      await expect(
        client().put("items", "d-tba-x", {}, 0),
      ).rejects.toBeInstanceOf(QueueRejected);
    }
  });

  it("429 with a non-JSON body is still throttling", async () => {
    respondText(429, "slow down");
    await expect(
      client().put("items", "d-tba-x", {}, 0),
    ).rejects.toBeInstanceOf(QueueThrottled);
  });

  it("5xx with a non-JSON body is a general failure", async () => {
    respondText(503, "<html>bad gateway</html>");
    const error = await client()
      .put("items", "d-tba-x", {}, 0)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(QueueRejected);
    expect(error).not.toBeInstanceOf(QueueConflict);
  });
});
