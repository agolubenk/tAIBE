import { describe, expect, it, vi } from "vite-plus/test";
import { decodeWire } from "../../view/wire-format.js";
import { registerTools } from "../register.js";

type Handler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}>;

function setup(answer: unknown = { ok: true }) {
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

describe("forest read tools", () => {
  it("lists approvals with the status filter and paging in the query", async () => {
    const { client, call } = setup({ items: [], nextCursor: null });

    await call("forest_list_approvals", {
      workspaceId: "ws",
      status: "pending",
      take: 10,
      cursor: "c1",
    });

    expect(client.json).toHaveBeenCalledWith(
      "/api/forest/ws/approvals?status=pending&cursor=c1&take=10",
      { method: "GET", headers: {} },
    );
  });

  it("lists sectors narrowed by status", async () => {
    const { client, call } = setup({ items: [] });

    const result = await call("forest_list_sectors", {
      workspaceId: "ws",
      status: "stale",
    });

    expect(client.json).toHaveBeenCalledWith(
      "/api/forest/ws/sectors?status=stale",
      { method: "GET", headers: {} },
    );
    expect(
      (decodeWire(result.content[0]?.text ?? "") as { data: unknown }).data,
    ).toEqual({ items: [] });
  });

  it("reads the WIP status of the workspace", async () => {
    const { client, call } = setup({ limit: 2, inProgress: 1 });

    const result = await call("forest_wip_status", { workspaceId: "ws" });

    expect(result.isError).toBe(false);
    expect(client.json).toHaveBeenCalledWith("/api/forest/ws/wip-status", {
      method: "GET",
      headers: {},
    });
    expect(
      (decodeWire(result.content[0]?.text ?? "") as { data: unknown }).data,
    ).toEqual({ limit: 2, inProgress: 1 });
  });
});
