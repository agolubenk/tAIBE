import { describe, expect, it, vi } from "vite-plus/test";
import { registerTools } from "../register.js";

type Handler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}>;

function setup(answer: unknown = { fingerprint: "f", sections: {} }) {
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

const FINGERPRINT = "0123456789abcdef0123456789abcdef";

describe("forest line packet tools (TB-10, TB-139)", () => {
  it("reads the packet of the line named in the query", async () => {
    const { client, call } = setup();

    const result = await call("forest_get_line_packet", {
      workspaceId: "ws 1",
      line: "key:k1:agent 1",
    });

    expect(result.isError).toBe(false);
    expect(client.json).toHaveBeenCalledWith(
      `/api/forest/ws%201/line-packet?${new URLSearchParams({ line: "key:k1:agent 1" }).toString()}`,
      { method: "GET", headers: {} },
    );
  });

  it("acknowledges with the fingerprint, sections and builtAt, the session in its header", async () => {
    const { client, call } = setup({ ok: true });

    const result = await call("forest_ack_line_packet", {
      workspaceId: "ws",
      session: "dev-1",
      line: "agent:u1",
      fingerprint: FINGERPRINT,
      sections: { state: "aaa", cards: "bbb" },
      builtAt: "2027-01-02T08:00:00.000Z",
    });

    expect(result.isError).toBe(false);
    expect(client.json).toHaveBeenCalledWith("/api/forest/ws/line-packet/ack", {
      method: "POST",
      headers: { "x-t-boards-session": "dev-1" },
      body: JSON.stringify({
        line: "agent:u1",
        fingerprint: FINGERPRINT,
        sections: { state: "aaa", cards: "bbb" },
        builtAt: "2027-01-02T08:00:00.000Z",
      }),
    });
  });

  it("leaves builtAt out when it is not sent", async () => {
    const { client, call } = setup({ ok: true });

    await call("forest_ack_line_packet", {
      workspaceId: "ws",
      session: "dev-1",
      line: "agent:u1",
      fingerprint: FINGERPRINT,
      sections: {},
    });

    const body = (client.json.mock.calls[0] as [string, { body: string }])[1]
      .body;
    expect(JSON.parse(body)).toEqual({
      line: "agent:u1",
      fingerprint: FINGERPRINT,
      sections: {},
    });
  });

  it("refuses an ack with a fingerprint that cannot be the packet's", async () => {
    const { client, call } = setup();

    const tooShort = await call("forest_ack_line_packet", {
      workspaceId: "ws",
      session: "dev-1",
      line: "agent:u1",
      fingerprint: "abc",
      sections: {},
    });
    const noSession = await call("forest_ack_line_packet", {
      workspaceId: "ws",
      line: "agent:u1",
      fingerprint: FINGERPRINT,
      sections: {},
    });

    expect(tooShort.isError).toBe(true);
    expect(noSession.isError).toBe(true);
    expect(client.json).not.toHaveBeenCalled();
  });
});
