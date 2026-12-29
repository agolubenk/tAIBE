import { describe, expect, it } from "vite-plus/test";
import {
  resolveTargetConfigPath,
  validateCustomConfigPathInput,
} from "./targets.js";

describe("validateCustomConfigPathInput", () => {
  it("accepts a trimmed absolute .json path", () => {
    expect(validateCustomConfigPathInput("  /tmp/mcp.json  ")).toEqual({
      ok: true,
      path: "/tmp/mcp.json",
    });
  });

  it("refuses an empty, relative or non-JSON path", () => {
    expect(validateCustomConfigPathInput("   ")).toEqual({
      ok: false,
      message: "Path is required",
    });
    expect(validateCustomConfigPathInput("mcp.json")).toEqual({
      ok: false,
      message: "Path must be absolute",
    });
    expect(validateCustomConfigPathInput("/tmp/mcp.txt")).toEqual({
      ok: false,
      message: "Path must end with .json",
    });
  });
});

describe("resolveTargetConfigPath", () => {
  it("keeps the project target inside the given directory", () => {
    expect(
      resolveTargetConfigPath("cursor-project", { cwd: "/work/app" }),
    ).toBe("/work/app/.cursor/mcp.json");
  });

  it("uses the validated custom path", () => {
    expect(
      resolveTargetConfigPath("custom", {
        cwd: "/work/app",
        customPath: "/etc/mcp.json",
      }),
    ).toBe("/etc/mcp.json");
    expect(() =>
      resolveTargetConfigPath("custom", { cwd: "/work/app" }),
    ).toThrow("Path is required");
  });
});
