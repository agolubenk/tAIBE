import { describe, expect, it, vi } from "vite-plus/test";
import { registerTools } from "../register.js";

type Handler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}>;

function setup(answer: unknown = { released: true }) {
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

describe("forest lease and grow tools", () => {
  it("releases a lease with its fencing token under the session header", async () => {
    const { client, call } = setup();

    const result = await call("forest_release_lease", {
      workspaceId: "ws",
      taskId: "t1",
      session: "dev-1",
      fencingToken: 7,
    });

    expect(result.isError).toBe(false);
    expect(client.json).toHaveBeenCalledWith("/api/forest/ws/leases/release", {
      method: "POST",
      headers: { "x-t-boards-session": "dev-1" },
      body: JSON.stringify({ taskId: "t1", fencingToken: 7 }),
    });
  });

  it("refuses a release without a fencing token", async () => {
    const { client, call } = setup();

    const result = await call("forest_release_lease", {
      workspaceId: "ws",
      taskId: "t1",
      session: "dev-1",
    });

    expect(result.isError).toBe(true);
    expect(client.json).not.toHaveBeenCalled();
  });

  it("grows a project from seeds", async () => {
    const { client, call } = setup({ projectId: "p1" });

    const result = await call("forest_grow", {
      workspaceId: "ws",
      seedIds: ["s1", "s2"],
      name: "Новый лес",
      slug: "forest",
    });

    expect(result.isError).toBe(false);
    expect(client.json).toHaveBeenCalledWith("/api/forest/ws/grow", {
      method: "POST",
      headers: {},
      body: JSON.stringify({
        seedIds: ["s1", "s2"],
        name: "Новый лес",
        slug: "forest",
      }),
    });
  });

  it("refuses to grow without seeds", async () => {
    const { client, call } = setup();

    const result = await call("forest_grow", {
      workspaceId: "ws",
      seedIds: [],
      name: "Новый лес",
      slug: "forest",
    });

    expect(result.isError).toBe(true);
    expect(client.json).not.toHaveBeenCalled();
  });
});
