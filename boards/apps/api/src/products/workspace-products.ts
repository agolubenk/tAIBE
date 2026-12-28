import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

// TB-207: one workspace → product map for the boards server. The product's
// entry in the product registry (instances/<slug>.json, copied to the server
// and named by INSTANCES_DIR) gives the rest: the push-back repo and branch
// and the claude-mem roots. The plan product is the product itself. The four
// older settings are read as overrides for one more release and log one line
// that they are deprecated.
export type ProductInfo = {
  slug: string;
  repo: string | null;
  branch: string;
  memoryRoots: string[];
};

const PRODUCT_SLUG = /^[a-z0-9-]{1,40}$/;
const DEFAULT_BRANCH = "main";

type Env = Record<string, string | undefined>;

// «<workspaceId>=<product>,…»; a pair with a bad slug is dropped.
export function parseWorkspacePairs(
  value: string | undefined,
): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const pair of (value ?? "").split(",")) {
    const [workspaceId, product] = pair.split("=").map((part) => part.trim());
    if (workspaceId && product && PRODUCT_SLUG.test(product)) {
      pairs.set(workspaceId, product);
    }
  }
  return pairs;
}

let registryCache: { dir: string; registry: Map<string, ProductInfo> } | null =
  null;

export function resetProductRegistryCache(): void {
  registryCache = null;
}

function readRegistry(dir: string): Map<string, ProductInfo> {
  const registry = new Map<string, ProductInfo>();
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? String(error);
    console.warn(
      `products: registry directory ${dir} is not readable (${code}); derived settings stay empty`,
    );
    return registry;
  }
  for (const file of files.sort()) {
    if (!file.endsWith(".json") || file.startsWith("_")) continue;
    try {
      const data = JSON.parse(readFileSync(join(dir, file), "utf8")) as {
        slug?: unknown;
        repo_root?: unknown;
        github?: { repo?: unknown; guard?: { branch?: unknown } };
      };
      const slug =
        typeof data.slug === "string" ? data.slug : file.slice(0, -5);
      if (!PRODUCT_SLUG.test(slug)) continue;
      const repo =
        typeof data.github?.repo === "string" ? data.github.repo : null;
      const guardBranch = data.github?.guard?.branch;
      const branch =
        typeof guardBranch === "string" && guardBranch.trim()
          ? guardBranch.trim()
          : DEFAULT_BRANCH;
      const root =
        typeof data.repo_root === "string" ? basename(data.repo_root) : "";
      registry.set(slug, {
        slug,
        repo,
        branch,
        memoryRoots: root ? [root] : [],
      });
    } catch (error) {
      console.warn(
        `products: ${file} left out (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }
  return registry;
}

export function productRegistry(
  env: Env = process.env,
): Map<string, ProductInfo> {
  const dir = env.INSTANCES_DIR?.trim();
  if (!dir) return new Map();
  if (registryCache?.dir !== dir) {
    registryCache = { dir, registry: readRegistry(dir) };
  }
  return registryCache.registry;
}

const warnedDeprecated = new Set<string>();

export function warnDeprecated(name: string, replacement: string): void {
  if (warnedDeprecated.has(name)) return;
  warnedDeprecated.add(name);
  console.warn(
    `${name} is deprecated (TB-207): ${replacement}; it overrides for one more release`,
  );
}

export function resetDeprecatedWarnings(): void {
  warnedDeprecated.clear();
}

// The workspace → product map: WORKSPACE_PRODUCTS, with the old
// OQ_WORKSPACE_PRODUCTS as an override for one more release.
export function readWorkspaceProducts(
  env: Env = process.env,
): Map<string, string> {
  const products = parseWorkspacePairs(env.WORKSPACE_PRODUCTS);
  const legacy = parseWorkspacePairs(env.OQ_WORKSPACE_PRODUCTS);
  if (legacy.size > 0) {
    warnDeprecated(
      "OQ_WORKSPACE_PRODUCTS",
      "set WORKSPACE_PRODUCTS=<workspaceId>=<product>,… instead",
    );
    for (const [workspaceId, product] of legacy) {
      products.set(workspaceId, product);
    }
  }
  return products;
}

// The plan product of each mapped workspace is its product; the old
// OQ_PLAN_PRODUCTS still overrides it for one more release.
export function readPlanProducts(
  workspaces: ReadonlyMap<string, string>,
  env: Env = process.env,
): Map<string, string> {
  const plan = new Map(
    [...workspaces].map(([workspaceId, product]) => [workspaceId, product]),
  );
  const legacy = parseWorkspacePairs(env.OQ_PLAN_PRODUCTS);
  if (legacy.size > 0) {
    warnDeprecated(
      "OQ_PLAN_PRODUCTS",
      "the plan product now follows WORKSPACE_PRODUCTS; remove it",
    );
    for (const workspaceId of plan.keys()) {
      const product = legacy.get(workspaceId);
      if (product) plan.set(workspaceId, product);
    }
  }
  return plan;
}
