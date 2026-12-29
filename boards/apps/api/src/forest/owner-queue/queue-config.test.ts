import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { isOffPlanRow, rowProduct } from "./plan-types";
import {
  itemIdPrefix,
  planDocId,
  queuePublicUrl,
  readOwnerQueueConfig,
} from "./queue-config";

const base = {
  OQ_URL: "https://ops.test",
  OQ_TOKEN_FILE: "/run/secrets/oq",
  OQ_TOKEN_NAME: "t-boards",
  OQ_WORKSPACE_PRODUCTS: "lav=hr-helper,eval=hr-helper",
};

describe("WORKSPACE_PRODUCTS (TB-207)", () => {
  it("reads one map: queue and plan products are the workspace's product", () => {
    const config = readOwnerQueueConfig({
      ...base,
      OQ_WORKSPACE_PRODUCTS: "",
      WORKSPACE_PRODUCTS: "lav=hr-helper, eval=taibe",
    });
    expect([...(config?.products ?? [])]).toEqual([
      ["lav", "hr-helper"],
      ["eval", "taibe"],
    ]);
    expect([...(config?.plan.products ?? [])]).toEqual([
      ["lav", "hr-helper"],
      ["eval", "taibe"],
    ]);
  });

  it("keeps OQ_PLAN_PRODUCTS as an override of the derived plan product", () => {
    const config = readOwnerQueueConfig({
      ...base,
      OQ_WORKSPACE_PRODUCTS: "",
      WORKSPACE_PRODUCTS: "lav=hr-helper, eval=taibe",
      OQ_PLAN_PRODUCTS: "eval=hr-helper",
    });
    expect([...(config?.plan.products ?? [])]).toEqual([
      ["lav", "hr-helper"],
      ["eval", "hr-helper"],
    ]);
  });
});

describe("OQ_PLAN_PRODUCTS (TB-106)", () => {
  it("plans a mapped workspace under its queue product without the variable", () => {
    const config = readOwnerQueueConfig(base);
    expect([...(config?.plan.products ?? [])]).toEqual([
      ["lav", "hr-helper"],
      ["eval", "hr-helper"],
    ]);
  });

  it("names the plan product and keeps the queue product for items", () => {
    const config = readOwnerQueueConfig({
      ...base,
      OQ_PLAN_PRODUCTS: " eval = taibe , other=x-y, bad=Taibe!",
    });
    expect([...(config?.products ?? [])]).toEqual([
      ["lav", "hr-helper"],
      ["eval", "hr-helper"],
    ]);
    // A workspace not mapped for the queue is not read, so it has no plan.
    expect([...(config?.plan.products ?? [])]).toEqual([
      ["lav", "hr-helper"],
      ["eval", "taibe"],
    ]);
  });

  it("does not turn the sync on by itself", () => {
    expect(
      readOwnerQueueConfig({
        ...base,
        OQ_WORKSPACE_PRODUCTS: "",
        OQ_PLAN_PRODUCTS: "eval=taibe",
      }),
    ).toBeNull();
  });
});

describe("queuePublicUrl (Q-3)", () => {
  it("uses the short queue address by default, QUEUE_DOMAIN when set, OPS_DOMAIN when it is empty", () => {
    expect(queuePublicUrl(base, "https://ops.test")).toBe(
      "https://queue.hrhelper.space",
    );
    expect(
      queuePublicUrl({ ...base, QUEUE_DOMAIN: "q.test" }, "https://ops.test"),
    ).toBe("https://q.test");
    expect(
      queuePublicUrl(
        { ...base, QUEUE_DOMAIN: "", OPS_DOMAIN: "ops.admin.hrhelper.space" },
        "https://ops.test",
      ),
    ).toBe("https://ops.admin.hrhelper.space");
    expect(
      queuePublicUrl(
        { ...base, QUEUE_DOMAIN: "", OPS_DOMAIN: "" },
        "https://ops.test",
      ),
    ).toBe("https://ops.test");
    expect(
      queuePublicUrl(
        {
          ...base,
          OQ_PUBLIC_URL: "https://public.test/",
          QUEUE_DOMAIN: "q.test",
        },
        "https://ops.test",
      ),
    ).toBe("https://public.test");
  });

  it("puts the short address into the queue URL of the config", () => {
    expect(readOwnerQueueConfig(base)?.publicUrl).toBe(
      "https://queue.hrhelper.space",
    );
    expect(
      readOwnerQueueConfig({ ...base, QUEUE_DOMAIN: "q.test" })?.publicUrl,
    ).toBe("https://q.test");
  });
});

describe("rowProduct (TB-106, queue_focus.py plan_rows)", () => {
  const products = ["hr-helper", "taibe"];

  it("gives a prefixed row to its product and the rest to the default", () => {
    expect(rowProduct("w-taibe-unplanned", products)).toBe("taibe");
    expect(rowProduct("w-taibe-focus", products)).toBe("taibe");
    expect(rowProduct("w-n-high", products)).toBe("hr-helper");
    expect(rowProduct("w-hr-helper-unplanned", products)).toBe("hr-helper");
  });

  it("reads both id orders: w-<product>-… and <product>-w-…", () => {
    expect(rowProduct("taibe-w-1", products)).toBe("taibe");
    expect(rowProduct("taibe-w-taibe-unplanned", products)).toBe("taibe");
    expect(rowProduct("taibe-x-w-1", ["hr-helper", "taibe", "taibe-x"])).toBe(
      "taibe-x",
    );
    expect(rowProduct("nope-w-1", products)).toBeNull();
  });

  it("takes the longest prefix and skips docs that are not rows", () => {
    expect(rowProduct("w-taibe-x-1", ["hr-helper", "taibe", "taibe-x"])).toBe(
      "taibe-x",
    );
    expect(rowProduct("cards-stats", products)).toBeNull();
    expect(rowProduct("w-n-high", ["taibe"])).toBeNull();
  });
});

describe("isOffPlanRow (F8)", () => {
  it("reads both id orders of the off-plan row", () => {
    expect(isOffPlanRow("w-taibe-unplanned")).toBe(true);
    expect(isOffPlanRow("taibe-w-taibe-unplanned")).toBe(true);
    expect(isOffPlanRow("taibe-w-unplanned")).toBe(true);
    expect(isOffPlanRow("w-taibe-focus")).toBe(false);
    expect(isOffPlanRow("w-taibe-unplanned-extra")).toBe(false);
  });
});

// The queue's public address lives in /opt/t-boards/.env; compose passes each
// variable the app reads explicitly, and install.sh keeps the OQ_* lines.
describe("owner queue deploy wiring", () => {
  const vps = path.resolve(__dirname, "../../../../../deploy/vps");
  const compose = readFileSync(path.join(vps, "compose.yml"), "utf8");
  const install = readFileSync(path.join(vps, "install.sh"), "utf8");
  const app = compose.match(
    /\n {2}app:\n([\s\S]*?)(?=\n {2}[a-z][\w-]*:\n)/,
  )?.[1];

  it("hands OQ_PUBLIC_URL to the app and keeps it in .env", () => {
    expect(app).toBeDefined();
    expect(app).toContain(`OQ_PUBLIC_URL: $\{OQ_PUBLIC_URL:-}`);
    const kept = install.match(/grep -E '([^']+)' "\$ROOT\/\.env\.prev"/)?.[1];
    expect(kept).toBeDefined();
    expect(new RegExp(kept ?? "$^").test("OQ_PUBLIC_URL=https://q.test")).toBe(
      true,
    );
  });
});

describe("planDocId (release lens #159)", () => {
  it("prefixes a non-default product and keeps the hr-helper form", () => {
    expect(planDocId("taibe", "due-taibe", "due")).toBe("taibe-due");
    expect(planDocId("taibe", "d-taibe-due-", "d-due-")).toBe("taibe-d-due-");
    expect(planDocId("hr-helper", "due-hr-helper", "due")).toBe(
      "due-hr-helper",
    );
    const id = planDocId("taibe", "d-taibe-focus-1", "d-focus-1");
    expect(id.startsWith(itemIdPrefix("taibe"))).toBe(true);
  });
});
