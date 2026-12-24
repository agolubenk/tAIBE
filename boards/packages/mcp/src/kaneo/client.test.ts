import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { withAgentIdentity, withSession } from "./agent-identity.js";
import { KaneoClient } from "./client.js";
import { rememberSessionMeta } from "./session-meta.js";

describe("KaneoClient", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("adds auth and json headers for requests with a body", async () => {
    const auth = {
      getAccessToken: vi.fn().mockResolvedValue("token-123"),
      clearToken: vi.fn().mockResolvedValue(undefined),
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );
    globalThis.fetch = fetchMock as typeof fetch;

    const client = new KaneoClient({
      baseUrl: "https://api.example.com",
      auth: auth as never,
    });

    await expect(
      client.json("/api/project", {
        method: "POST",
        body: JSON.stringify({ name: "Inbox" }),
      }),
    ).resolves.toEqual({ ok: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer token-123");
    expect(headers.get("Content-Type")).toBe("application/json");
  });

  it("sends the session's journal headers with every call", async () => {
    rememberSessionMeta("journal-client", {
      genome: "0123456789ab",
      prompt: "ba9876543210",
      wake: "human",
      parent: "r.abcd.ef01",
    });
    const auth = {
      getAccessToken: vi.fn().mockResolvedValue("token-123"),
      clearToken: vi.fn().mockResolvedValue(undefined),
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );
    globalThis.fetch = fetchMock as typeof fetch;
    const client = new KaneoClient({
      baseUrl: "https://api.example.com",
      auth: auth as never,
    });

    await withAgentIdentity(
      { harness: "claude-code", session: "journal-client" },
      () => client.json("/api/agent-journal/mcp-calls", { method: "POST" }),
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(init.headers);
    expect(headers.get("x-t-boards-genome")).toBe("0123456789ab");
    expect(headers.get("x-t-boards-prompt")).toBe("ba9876543210");
    expect(headers.get("x-t-boards-wake")).toBe("human");
    expect(headers.get("x-t-boards-parent")).toBe("r.abcd.ef01");
  });

  it("sends the session label as a header only when a header can carry it", async () => {
    const auth = {
      getAccessToken: vi.fn().mockResolvedValue("token-123"),
      clearToken: vi.fn().mockResolvedValue(undefined),
    };
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({ ok: true }), { status: 200 }),
        ),
      );
    globalThis.fetch = fetchMock as typeof fetch;
    const client = new KaneoClient({
      baseUrl: "https://api.example.com",
      auth: auth as never,
    });

    await withSession("night-1", () => client.json("/api/project"));
    await withSession("наследник", () => client.json("/api/project"));

    const latin = new Headers(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].headers,
    );
    const cyrillic = new Headers(
      (fetchMock.mock.calls[1] as [string, RequestInit])[1].headers,
    );
    expect(latin.get("x-t-boards-session")).toBe("night-1");
    expect(cyrillic.get("x-t-boards-session")).toBe(
      encodeURIComponent("наследник"),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("clears the cached token and retries once after a 401", async () => {
    const auth = {
      getAccessToken: vi
        .fn()
        .mockResolvedValueOnce("expired-token")
        .mockResolvedValueOnce("fresh-token"),
      clearToken: vi.fn().mockResolvedValue(undefined),
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ message: "Unauthorized", code: "UNAUTHORIZED" }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "task-1" }), { status: 200 }),
      );
    globalThis.fetch = fetchMock as typeof fetch;

    const client = new KaneoClient({
      baseUrl: "https://api.example.com",
      auth: auth as never,
    });

    await expect(client.json("/api/task/task-1")).resolves.toEqual({
      id: "task-1",
    });
    expect(auth.clearToken).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("surfaces api error messages when a request fails", async () => {
    const auth = {
      getAccessToken: vi.fn().mockResolvedValue("token-123"),
      clearToken: vi.fn().mockResolvedValue(undefined),
    };
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ message: "Task not found", code: "NOT_FOUND" }),
        {
          status: 404,
          headers: { "content-type": "application/json" },
        },
      ),
    ) as typeof fetch;

    const client = new KaneoClient({
      baseUrl: "https://api.example.com",
      auth: auth as never,
    });

    await expect(client.json("/api/task/missing")).rejects.toThrow(
      "/api/task/missing: Task not found (NOT_FOUND)",
    );
  });

  it("names missing permissions through the error code", async () => {
    const auth = {
      getAccessToken: vi.fn().mockResolvedValue("token-123"),
      clearToken: vi.fn().mockResolvedValue(undefined),
    };
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          message: "Insufficient API key scope",
          code: "API_KEY_SCOPE",
          missingPermissions: ["task:update"],
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      ),
    ) as typeof fetch;

    const client = new KaneoClient({
      baseUrl: "https://api.example.com",
      auth: auth as never,
    });

    await expect(client.json("/api/task/task-1")).rejects.toThrow(
      "/api/task/task-1: Insufficient API key scope (API_KEY_SCOPE)",
    );
  });

  it("falls back to a text body from an older API", async () => {
    const auth = {
      getAccessToken: vi.fn().mockResolvedValue("token-123"),
      clearToken: vi.fn().mockResolvedValue(undefined),
    };
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(
        new Response("Task not found", { status: 404 }),
      ) as typeof fetch;

    const client = new KaneoClient({
      baseUrl: "https://api.example.com",
      auth: auth as never,
    });

    await expect(client.json("/api/task/missing")).rejects.toThrow(
      /^\/api\/task\/missing: Task not found$/,
    );
  });
});
