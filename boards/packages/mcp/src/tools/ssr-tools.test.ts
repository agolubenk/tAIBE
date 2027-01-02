import { describe, expect, it, vi } from "vite-plus/test";
import { registerTools } from "./register.js";

type Handler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}>;

function setup(answer: unknown = { version: 3, content: "text" }) {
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

describe("ssr registry tools", () => {
  it("serves a skill by its name under the skill kind", async () => {
    const { client, call } = setup();

    const result = await call("get_skill", {
      workspaceId: "ws 1",
      name: "repo restructure",
    });

    expect(result.isError).toBe(false);
    expect(client.json).toHaveBeenCalledWith(
      "/api/ssr/ws%201/entities/by-name/repo%20restructure/content?kind=skill",
      { method: "GET" },
    );
  });

  it("asks for the previous version when '-1' is named", async () => {
    const { client, call } = setup();

    await call("get_rule", {
      workspaceId: "ws",
      name: "07-worktrees.md",
      version: "-1",
    });

    expect(client.json).toHaveBeenCalledWith(
      "/api/ssr/ws/entities/by-name/07-worktrees.md/content?kind=rule&version=-1",
      { method: "GET" },
    );
  });

  it("serves a prompt by default and a task-folder template when asked", async () => {
    const { client, call } = setup();

    await call("get_prompt", { workspaceId: "ws", name: "brief" });
    await call("get_prompt", {
      workspaceId: "ws",
      name: "brief",
      kind: "template",
      version: "12",
    });

    expect(client.json).toHaveBeenNthCalledWith(
      1,
      "/api/ssr/ws/entities/by-name/brief/content?kind=prompt",
      { method: "GET" },
    );
    expect(client.json).toHaveBeenNthCalledWith(
      2,
      "/api/ssr/ws/entities/by-name/brief/content?kind=template&version=12",
      { method: "GET" },
    );
  });

  it("refuses a version that is neither latest, -1 nor a number", async () => {
    const { client, call } = setup();

    const result = await call("get_skill", {
      workspaceId: "ws",
      name: "s",
      version: "v2",
    });

    expect(result.isError).toBe(true);
    expect(client.json).not.toHaveBeenCalled();
  });

  it("lists the registry entities of the workspace", async () => {
    const { client, call } = setup({ items: [] });

    const result = await call("ssr_list", { workspaceId: "ws 1" });

    expect(result.isError).toBe(false);
    expect(client.json).toHaveBeenCalledWith("/api/ssr/ws%201/entities", {
      method: "GET",
    });
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({ items: [] });
  });
});
