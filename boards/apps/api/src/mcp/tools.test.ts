import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { toMcpToolRegistrar } from "./tools";

describe("toMcpToolRegistrar", () => {
  it("keeps the tool's _meta in the registered config (SE-111)", () => {
    const configs = new Map<string, Record<string, unknown>>();
    const registrar = toMcpToolRegistrar({
      registerTool: (name, config) => configs.set(name, config),
    });
    const callback = async () =>
      ({ content: [{ type: "text", text: "" }] }) as CallToolResult;

    registrar.registerTool(
      "get_task",
      {
        description: "",
        inputSchema: z.object({ id: z.string() }),
        _meta: { "anthropic/alwaysLoad": true },
      },
      callback,
    );

    expect(configs.get("get_task")?._meta).toEqual({
      "anthropic/alwaysLoad": true,
    });
  });
});
