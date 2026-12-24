import { describe, expect, it, vi } from "vite-plus/test";
import { registerTools } from "../register.js";

type Handler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}>;

function setup() {
  const tools = new Map<
    string,
    {
      schema: { safeParse: (v: unknown) => { success: boolean } };
      handler: Handler;
    }
  >();
  const server = {
    registerTool: vi.fn(
      (name: string, config: { inputSchema: never }, handler: Handler) => {
        tools.set(name, { schema: config.inputSchema, handler });
      },
    ),
  };
  const client = { json: vi.fn().mockResolvedValue({ ok: true }) };
  registerTools(server as never, { client: client as never });
  const tool = (name: string) => {
    const found = tools.get(name);
    if (!found) throw new Error(`${name} is not registered`);
    return found;
  };
  return { tool, client };
}

describe("forest memory summary tool (TB-113, C-3)", () => {
  it("asks the tree summary and the sector summary by their own id", async () => {
    const { tool, client } = setup();

    await tool("forest_get_memory_summary").handler({
      workspaceId: "ws",
      treeId: "root 1",
    });
    await tool("forest_get_memory_summary").handler({
      workspaceId: "ws",
      sectorId: "sec-1",
    });

    expect(client.json).toHaveBeenNthCalledWith(
      1,
      "/api/forest/ws/memory/summary?treeId=root+1",
      { method: "GET", headers: {} },
    );
    expect(client.json).toHaveBeenNthCalledWith(
      2,
      "/api/forest/ws/memory/summary?sectorId=sec-1",
      { method: "GET", headers: {} },
    );
  });

  it("refuses neither or both of treeId and sectorId and calls nothing", async () => {
    const { tool, client } = setup();

    const none = await tool("forest_get_memory_summary").handler({
      workspaceId: "ws",
    });
    const both = await tool("forest_get_memory_summary").handler({
      workspaceId: "ws",
      treeId: "root-1",
      sectorId: "sec-1",
    });

    expect(none.isError).toBe(true);
    expect(both.isError).toBe(true);
    expect(client.json).not.toHaveBeenCalled();
  });
});
