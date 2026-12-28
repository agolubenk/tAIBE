import { defaultCounter } from "@kaneo/agent-format";
import { describe, expect, it, vi } from "vite-plus/test";
import type { z } from "zod";
import { decodeWire } from "../../view/wire-format.js";
import { registerTools } from "../register.js";
import { CARD_TOKENS_RULE } from "./card-tools.js";

type Handler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}>;

function setup(answer: unknown = { taskId: "t1" }) {
  const tools = new Map<string, Handler>();
  const server = {
    registerTool: vi.fn((name: string, _config: unknown, handler: Handler) => {
      tools.set(name, handler);
    }),
  };
  const client = { json: vi.fn().mockResolvedValue(answer) };
  registerTools(server as never, { client: client as never });
  const call = (name: string, args: Record<string, unknown>) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool(args);
  };
  return { client, call };
}

describe("forest card tools", () => {
  it("writes card fields with PUT under the lease headers, not in the body", async () => {
    const { client, call } = setup();

    const result = await call("forest_set_card_meta", {
      workspaceId: "ws1",
      taskId: "t 1",
      session: "dev-1",
      fencingToken: 3,
      branch: "fix/x",
      files: ["a.ts:10"],
    });

    expect(result.isError).toBe(false);
    expect(client.json).toHaveBeenCalledWith(
      "/api/forest/ws1/cards/t%201/meta",
      {
        method: "PUT",
        headers: { "x-t-boards-session": "dev-1", "x-t-boards-fence": "3" },
        body: JSON.stringify({ branch: "fix/x", files: ["a.ts:10"] }),
      },
    );
  });

  it("reports a finding with POST to the workspace route (TB-170)", async () => {
    const { client, call } = setup({
      taskId: "t1",
      action: "created",
      regressionOf: null,
    });
    const fingerprint = "a".repeat(64);
    const result = await call("forest_report_finding", {
      workspaceId: "ws1",
      projectId: "p1",
      fingerprint,
      source: "react-doctor",
      title: "react-doctor: no-array-index-key",
      description: "a.tsx:12",
    });

    expect(result.isError).toBe(false);
    const [path, init] = client.json.mock.calls[0] as [
      string,
      { method: string; body: string },
    ];
    expect(path).toBe("/api/forest/ws1/findings");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({
      projectId: "p1",
      fingerprint,
      source: "react-doctor",
      title: "react-doctor: no-array-index-key",
      description: "a.tsx:12",
    });
  });

  it("refuses a finding without a sha256 fingerprint before the call", async () => {
    const { client, call } = setup();
    await expect(
      call("forest_report_finding", {
        workspaceId: "ws1",
        projectId: "p1",
        fingerprint: "abc",
        source: "review-chain",
        title: "x",
        description: "",
      }),
    ).resolves.toMatchObject({ isError: true });
    expect(client.json).not.toHaveBeenCalled();
  });

  it("sends expectedMetaRevision in the body, apart from the task's expectedRevision header (TB-142)", async () => {
    const { client, call } = setup();

    await call("forest_set_card_meta", {
      workspaceId: "ws1",
      taskId: "t1",
      session: "dev-1",
      fencingToken: 3,
      contextPack: "do not: X",
      expectedMetaRevision: "2026-11-14T09:00:00.123Z",
    });

    expect(client.json).toHaveBeenCalledWith("/api/forest/ws1/cards/t1/meta", {
      method: "PUT",
      headers: { "x-t-boards-session": "dev-1", "x-t-boards-fence": "3" },
      body: JSON.stringify({
        contextPack: "do not: X",
        expectedMetaRevision: "2026-11-14T09:00:00.123Z",
      }),
    });
  });

  it("leaves half-baked to the owner: the tool has no such field", async () => {
    const { client, call } = setup();

    const result = await call("forest_set_card_meta", {
      workspaceId: "ws1",
      taskId: "t1",
      halfBaked: false,
    });

    expect(client.json).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
  });

  it("reads card fields through the view, keyed by the task id", async () => {
    const { client, call } = setup({
      taskId: "t1",
      halfBaked: true,
      report: "long",
    });

    const result = await call("forest_get_card_meta", {
      workspaceId: "ws1",
      taskId: "t1",
      fields: ["halfBaked"],
    });

    expect(client.json).toHaveBeenCalledWith("/api/forest/ws1/cards/t1/meta", {
      method: "GET",
      headers: {},
    });
    expect(
      (decodeWire(result.content[0]?.text ?? "") as { data: unknown }).data,
    ).toEqual({ id: "t1", halfBaked: true });
  });

  it("reads the context pack and keeps only what changed after since", async () => {
    const { client, call } = setup({
      id: "t1",
      title: "Card",
      comments: [
        { id: "c1", content: "old", createdAt: "2026-10-01T00:00:00.000Z" },
        { id: "c2", content: "new", createdAt: "2026-10-20T00:00:00.000Z" },
      ],
      truncated: [],
    });

    const result = await call("forest_get_context", {
      workspaceId: "ws1",
      taskId: "t1",
      since: "2026-10-10T00:00:00.000Z",
    });

    expect(client.json).toHaveBeenCalledWith(
      "/api/forest/ws1/cards/t1/context",
      { method: "GET", headers: {} },
    );
    const { data } = decodeWire(result.content[0]?.text ?? "") as {
      data: { comments: Array<{ id: string }> };
    };
    expect(data.comments.map((comment) => comment.id)).toEqual(["c2"]);
  });

  // TB-192: the memory route masks the titles for a caller with a token
  // (maskForTokenCaller). The tool reads only that route and passes its
  // answer on, so no unmasked copy reaches the agent another way.
  it("returns the card memory as the API masked it, from the one route", async () => {
    const answer = {
      available: true,
      stale: false,
      fetchedAt: "2026-11-15T00:00:00.000Z",
      scanned: 1,
      items: [
        {
          id: 7,
          type: "change",
          title: "t1: rotated [REDACTED:api_key]",
          subtitle: null,
          createdAt: "2026-11-15T00:00:00.000Z",
          matchedOn: "task-id",
          matchedValue: "t1",
          source: "text",
        },
      ],
    };
    const { client, call } = setup(answer);

    const result = await call("forest_get_card_memory", {
      workspaceId: "ws1",
      taskId: "t1",
    });

    expect(result.isError).toBe(false);
    expect(client.json).toHaveBeenCalledTimes(1);
    expect(client.json).toHaveBeenCalledWith(
      "/api/forest/ws1/cards/t1/memory",
      {
        method: "GET",
        headers: {},
      },
    );
    expect(decodeWire(result.content[0]?.text ?? "")).toMatchObject({
      data: answer,
    });
  });
});

describe("card tokens rule (D-018)", () => {
  it("tells the writer to use provider usage, price cache in costUsd, o200k only without usage", () => {
    const configs = new Map<string, { inputSchema: z.ZodObject }>();
    const server = {
      registerTool: vi.fn((name: string, config: never) => {
        configs.set(name, config);
      }),
    };
    registerTools(server as never, { client: { json: vi.fn() } as never });

    const tokens = configs.get("forest_set_card_meta")?.inputSchema.shape
      .tokens as z.ZodType | undefined;
    expect(tokens?.description).toBe(CARD_TOKENS_RULE);
    expect(CARD_TOKENS_RULE).toMatch(/provider usage/);
    expect(CARD_TOKENS_RULE).toMatch(/o200k_base/);
    // D-018 names cache: it is priced, not dropped.
    expect(CARD_TOKENS_RULE).toMatch(/Cache counts in costUsd/);
    // One count for every provider: OpenAI-style prompt_tokens holds cache.
    expect(CARD_TOKENS_RULE).toMatch(/input without cache \+ output/);
    expect(CARD_TOKENS_RULE).toMatch(/o200k_base of input \+ output text/);
  });

  // The rule rides in every tools/list of a session that sees the tool.
  it("costs at most 42 tokens", () => {
    expect(defaultCounter.count(CARD_TOKENS_RULE)).toBeLessThanOrEqual(42);
  });
});
