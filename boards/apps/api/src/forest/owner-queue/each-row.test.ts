import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import {
  eachRow,
  REJECT_PAUSE_MS,
  resetRejectedForTest,
  withoutPaused,
} from "./each-row";
import {
  httpQueueClient,
  QueueConflict,
  QueueRejected,
  QueueThrottled,
} from "./queue-client";

const rows = ["a", "b", "c"].map((id) => ({ id, workspaceId: "ws1" }));

describe("paused requests do not starve new ones (Control lens on #151)", () => {
  beforeEach(() => resetRejectedForTest());

  it("30 refused requests leave the share of the next pass to the new ones", async () => {
    const take = 30;
    const old = Array.from({ length: take }, (_, i) => ({
      id: `old${i}`,
      workspaceId: "ws1",
    }));
    const refuse = async () => {
      throw new QueueRejected("HTTP 422", 422);
    };
    await eachRow(
      old,
      refuse,
      vi.fn(async () => {}),
      () => 1000,
    );
    const fresh = [...old, { id: "new", workspaceId: "ws1" }];
    const seen: string[] = [];
    await eachRow(
      withoutPaused(fresh, () => 2000).slice(0, take),
      async (row) => {
        seen.push(row.id);
      },
      vi.fn(async () => {}),
      () => 2000,
    );
    expect(seen).toEqual(["new"]);
  });

  it("journals a refused request once, not once per pause", async () => {
    const journal = vi.fn(async () => {});
    const refuse = async () => {
      throw new QueueRejected("HTTP 422", 422);
    };
    const one = [{ id: "a", workspaceId: "ws1" }];
    await eachRow(one, refuse, journal, () => 0);
    await eachRow(one, refuse, journal, () => REJECT_PAUSE_MS);
    await eachRow(one, refuse, journal, () => 2 * REJECT_PAUSE_MS);
    expect(journal).toHaveBeenCalledTimes(1);
  });

  it("a failed journal write ends the pass and does not pause the request", async () => {
    const refuse = async () => {
      throw new QueueRejected("HTTP 422", 422);
    };
    const one = [{ id: "a", workspaceId: "ws1" }];
    await expect(
      eachRow(
        one,
        refuse,
        async () => {
          throw new Error("database down");
        },
        () => 0,
      ),
    ).rejects.toThrow("database down");
    expect(withoutPaused(one, () => 1)).toEqual(one);
  });
});

describe("eachRow (TB-110)", () => {
  beforeEach(() => resetRejectedForTest());

  it("a refused document skips only its request; the others still run", async () => {
    const seen: string[] = [];
    const journal = vi.fn(async () => {});
    await eachRow(
      rows,
      async (row) => {
        seen.push(row.id);
        if (row.id === "b") throw new QueueRejected("HTTP 422 links.0", 422);
      },
      journal,
      () => 1000,
    );
    expect(seen).toEqual(["a", "b", "c"]);
    expect(journal).toHaveBeenCalledTimes(1);
    expect(journal).toHaveBeenCalledWith(
      "ws1",
      "queue.item_rejected",
      "b",
      "HTTP 422 links.0",
    );
  });

  it("pauses the refused request, then tries it again", async () => {
    const journal = vi.fn(async () => {});
    const refuse = async (row: { id: string }) => {
      if (row.id === "b") throw new QueueRejected("HTTP 400", 400);
    };
    await eachRow(rows, refuse, journal, () => 1000);
    const seen: string[] = [];
    const record = async (row: { id: string }) => {
      seen.push(row.id);
    };
    await eachRow(rows, record, journal, () => 1000 + REJECT_PAUSE_MS - 1);
    expect(seen).toEqual(["a", "c"]);
    seen.length = 0;
    await eachRow(rows, record, journal, () => 1000 + REJECT_PAUSE_MS);
    expect(seen).toEqual(["a", "b", "c"]);
  });

  it("a version race skips the item without a journal row", async () => {
    const journal = vi.fn(async () => {});
    const seen: string[] = [];
    await eachRow(
      rows,
      async (row) => {
        seen.push(row.id);
        if (row.id === "a") throw new QueueConflict("version");
      },
      journal,
    );
    expect(seen).toEqual(["a", "b", "c"]);
    expect(journal).not.toHaveBeenCalled();
  });

  it("any other failure ends the pass", async () => {
    const seen: string[] = [];
    await expect(
      eachRow(
        rows,
        async (row) => {
          seen.push(row.id);
          throw new Error("HTTP 503");
        },
        vi.fn(async () => {}),
      ),
    ).rejects.toThrow("HTTP 503");
    expect(seen).toEqual(["a"]);
  });
});

describe("httpQueueClient status mapping (TB-110)", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const client = () => {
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
  };
  const respond = (status: number, body: unknown) => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "Content-Type": "application/json" },
        }),
    ) as typeof fetch;
  };

  it("422 and 400 are a refused document", async () => {
    respond(422, { error: "links.0: Expected object" });
    await expect(
      client().put("items", "d-tba-x", {}, 0),
    ).rejects.toBeInstanceOf(QueueRejected);
    respond(400, { error: "bad" });
    await expect(
      client().put("items", "d-tba-x", {}, 0),
    ).rejects.toBeInstanceOf(QueueRejected);
  });

  // TB-270: the token does not see the product of the id.
  it("404 of the queue on a write is a refused document, on a read it is none", async () => {
    respond(404, { error: "Нет такого документа" });
    const error = await client()
      .put("items", "taibe-d-due-20261127", {}, 0)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QueueRejected);
    expect((error as QueueRejected).status).toBe(404);
    expect(await client().get("items", "taibe-d-due-20261127")).toBeNull();
  });

  it("404 without the queue's error is a wrong address: a general failure", async () => {
    respond(404, {});
    const error = await client()
      .put("items", "d-tba-x", {}, 0)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(QueueRejected);
  });

  // TB-335: the console's own 404 on an unknown path also carries the error field.
  it("404 on an unknown path (code not_found) is a general failure, not a refused document", async () => {
    respond(404, { error: "Не найдено", code: "not_found" });
    for (const request of [
      () => client().put("items", "d-tba-x", {}, 0),
      () => client().get("items", "d-tba-x"),
    ]) {
      const error = await request().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(QueueRejected);
    }
  });

  it("401, 429 and 503 stay general failures", async () => {
    for (const status of [401, 429, 503]) {
      respond(status, { error: "x" });
      const error = await client()
        .put("items", "d-tba-x", {}, 0)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(QueueRejected);
      expect(error).not.toBeInstanceOf(QueueConflict);
      // TB-119: the plan run tells a 429 from the others; the pass does not.
      expect(error instanceof QueueThrottled).toBe(status === 429);
    }
  });

  // TB-355: a cut body, a read timeout or a non-JSON answer on 200 is a
  // failure, not an empty answer.
  const respondRaw = (status: number, body: string) => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response(body, {
          status,
          headers: { "Content-Type": "application/json" },
        }),
    ) as typeof fetch;
  };

  it("200 with a broken or non-JSON body throws for every call", async () => {
    const calls = [
      () => client().get("items", "d1"),
      () => client().put("items", "d1", {}, 0),
      () => client().patch("items", "d1", {}),
      () => client().history("items", "d1"),
      () => client().list("items", 0),
      () => client().files("d1"),
    ];
    for (const body of ['{"docs":', "", "<html>", "[1,2]"]) {
      for (const run of calls) {
        respondRaw(200, body);
        const error = await run().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(QueueRejected);
        expect(error).not.toBeInstanceOf(QueueConflict);
        expect(error).not.toBeInstanceOf(QueueThrottled);
      }
    }
  });

  it("a 200 without the expected field throws", async () => {
    respond(200, {});
    for (const run of [
      () => client().get("items", "d1"),
      () => client().history("items", "d1"),
      () => client().list("items", 0),
      () => client().files("d1"),
    ]) {
      await expect(run()).rejects.toBeInstanceOf(Error);
    }
    respond(200, { events: null, docs: {}, files: "x" });
    for (const run of [
      () => client().history("items", "d1"),
      () => client().list("items", 0),
      () => client().files("d1"),
    ]) {
      await expect(run()).rejects.toBeInstanceOf(Error);
    }
  });

  it("a 200 with the expected fields still reads", async () => {
    respond(200, {
      id: "d1",
      version: 1,
      data: { a: 1 },
      updatedAt: 5,
      events: [{ at: 1, actor: "t", action: "create", after: null }],
      docs: [{ id: "d1", version: 1, data: {}, updatedAt: 5 }],
      files: [
        { id: "f1", name: "a.txt", kind: "text", size: 1, createdAt: "t" },
      ],
    });
    const c = client();
    expect((await c.get("items", "d1"))?.version).toBe(1);
    expect(await c.history("items", "d1")).toHaveLength(1);
    expect((await c.list("items", 0)).docs).toHaveLength(1);
    expect(await c.files("d1")).toHaveLength(1);
  });

  it("an error status still reads without a body", async () => {
    respondRaw(503, "");
    await expect(client().get("items", "d1")).rejects.toThrow("HTTP 503");
    respondRaw(404, "");
    expect(await client().get("items", "d1")).toBeNull();
  });
});
