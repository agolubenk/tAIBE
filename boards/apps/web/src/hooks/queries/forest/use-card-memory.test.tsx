import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ calls: 0 }));

vi.mock("@/fetchers/forest/get-card-memory", () => ({
  default: () => {
    state.calls += 1;
    return Promise.resolve({ available: false, reason: "no-product-map" });
  },
}));

import useCardMemory, { memoryRefetchInterval } from "./use-card-memory";

// The app's own defaults (query-client/index.ts): no refetch on mount.
const client = () =>
  new QueryClient({
    defaultOptions: { queries: { refetchOnMount: false, retry: false } },
  });

const wrap =
  (queryClient: QueryClient) =>
  ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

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

describe("useCardMemory (TB-255)", () => {
  it("reads a cached no-product-map answer again when the card reopens", async () => {
    state.calls = 0;
    const queryClient = client();
    const first = renderHook(() => useCardMemory("w", "t"), {
      wrapper: wrap(queryClient),
    });
    await waitFor(() => expect(first.result.current.data).toBeTruthy());
    expect(state.calls).toBe(1);
    first.unmount();

    const second = renderHook(() => useCardMemory("w", "t"), {
      wrapper: wrap(queryClient),
    });
    await waitFor(() => expect(state.calls).toBe(2));
    expect(second.result.current.data?.reason).toBe("no-product-map");
  });
});
