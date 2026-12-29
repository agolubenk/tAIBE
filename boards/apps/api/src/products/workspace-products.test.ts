import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  productRegistry,
  readPlanProducts,
  readWorkspaceProducts,
  resetDeprecatedWarnings,
  resetProductRegistryCache,
} from "./workspace-products";

describe("workspace → product map (TB-207)", () => {
  let dir: string;

  beforeEach(() => {
    vi.restoreAllMocks();
    resetDeprecatedWarnings();
    resetProductRegistryCache();
    dir = mkdtempSync(join(tmpdir(), "tb207-instances-"));
    writeFileSync(
      join(dir, "taibe.json"),
      JSON.stringify({
        slug: "taibe",
        repo_root: "/Users/t/Development/tAIBE",
        github: {
          repo: "agolubenk/tAIBE",
          guard: { branch: "board-agents" },
        },
      }),
    );
    writeFileSync(
      join(dir, "hr-helper.json"),
      JSON.stringify({
        slug: "hr-helper",
        repo_root: "/Users/t/Development/HR_Helper-v2",
        github: { repo: "agolubenk/HR_Helper-v2" },
      }),
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads the one map from WORKSPACE_PRODUCTS", () => {
    const products = readWorkspaceProducts({
      WORKSPACE_PRODUCTS: "ws1=taibe, ws2=hr-helper, bad=Taibe!",
    });
    expect([...products]).toEqual([
      ["ws1", "taibe"],
      ["ws2", "hr-helper"],
    ]);
  });

  it("derives the plan product from the workspace's product", () => {
    const products = readWorkspaceProducts({
      WORKSPACE_PRODUCTS: "ws1=taibe,ws2=hr-helper",
    });
    expect([...readPlanProducts(products, {})]).toEqual([
      ["ws1", "taibe"],
      ["ws2", "hr-helper"],
    ]);
  });

  it("derives repo, branch and claude-mem roots from the product registry", () => {
    const registry = productRegistry({ INSTANCES_DIR: dir });
    expect(registry.get("taibe")).toEqual({
      slug: "taibe",
      repo: "agolubenk/tAIBE",
      branch: "board-agents",
      memoryRoots: ["tAIBE"],
    });
    expect(registry.get("hr-helper")).toEqual({
      slug: "hr-helper",
      repo: "agolubenk/HR_Helper-v2",
      branch: "main",
      memoryRoots: ["HR_Helper-v2"],
    });
  });

  it("reads the old settings as overrides and logs one deprecation line", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const env = {
      WORKSPACE_PRODUCTS: "ws1=taibe,ws2=hr-helper",
      OQ_WORKSPACE_PRODUCTS: "ws2=taibe,ws3=taibe",
      OQ_PLAN_PRODUCTS: "ws1=hr-helper",
    };
    const products = readWorkspaceProducts(env);
    expect([...products]).toEqual([
      ["ws1", "taibe"],
      ["ws2", "taibe"],
      ["ws3", "taibe"],
    ]);
    expect([...readPlanProducts(products, env)]).toEqual([
      ["ws1", "hr-helper"],
      ["ws2", "taibe"],
      ["ws3", "taibe"],
    ]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      "OQ_WORKSPACE_PRODUCTS is deprecated",
    );
    expect(String(warn.mock.calls[1]?.[0])).toContain(
      "OQ_PLAN_PRODUCTS is deprecated",
    );
    // Once per process: the next read stays quiet.
    readWorkspaceProducts(env);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
