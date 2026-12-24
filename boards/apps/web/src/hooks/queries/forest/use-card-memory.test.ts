import { describe, expect, it } from "vite-plus/test";
import { memoryRefetchInterval } from "./use-card-memory";

const at = (reason: string | null | undefined) => ({
  state: { data: reason === undefined ? undefined : { reason } },
});

describe("memoryRefetchInterval (TB-255)", () => {
  it("stops polling when the workspace has no product map", () => {
    expect(memoryRefetchInterval(at("no-product-map"))).toBe(false);
  });

  it("keeps the slow refresh for a sleeping proxy and the normal answer", () => {
    expect(memoryRefetchInterval(at("worker-unreachable"))).toBe(120_000);
    expect(memoryRefetchInterval(at(null))).toBe(120_000);
    expect(memoryRefetchInterval(at(undefined))).toBe(120_000);
  });
});
