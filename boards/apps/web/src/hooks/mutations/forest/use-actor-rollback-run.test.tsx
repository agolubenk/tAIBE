import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ActorPortion } from "@/components/forest/actor-rollback/actor-rollback-types";
import useActorRollbackRun from "./use-actor-rollback-run";

// R-023 rule 4 (TB-43 S43-2): one run at a time, also for a double click that
// lands before the button is disabled. The leaves are stubbed: their own tests
// are rollback-totals.test.ts.
const api = vi.hoisted(() => ({ rollback: vi.fn() }));
vi.mock("@/fetchers/forest/rollback-actor", () => ({ default: api.rollback }));
vi.mock("@/components/forest/actor-rollback/rollback-totals", () => ({
  EMPTY_TOTALS: {
    reverted: 0,
    already: 0,
    conflict: 0,
    fixed: 0,
    failed: 0,
    approvalsRejected: 0,
    portions: 0,
    failedCards: [],
    conflicts: [],
  },
  addPortion: (totals: { reverted: number }, portion: ActorPortion) => ({
    ...totals,
    reverted: totals.reverted + portion.counts.reverted,
  }),
  portionStep: (portion: ActorPortion) =>
    portion.remaining === 0
      ? { kind: "done" }
      : { kind: "next", expectEdits: portion.remaining },
}));

const portion = (reverted: number, remaining: number): ActorPortion => ({
  counts: { reverted, already: 0, conflict: 0, fixed: 0, failed: 0 },
  remaining,
  approvalsRejected: 0,
  cards: [],
  cardRefs: [],
});

function hook() {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(
    () => useActorRollbackRun({ workspaceId: "ws", actor: "agent:u1" }),
    { wrapper },
  );
}

beforeEach(() => api.rollback.mockReset());

describe("useActorRollbackRun", () => {
  it("makes one call for two presses in the same tick and keeps the first total", async () => {
    let finish!: (value: ActorPortion) => void;
    api.rollback.mockReturnValueOnce(
      new Promise<ActorPortion>((resolve) => {
        finish = resolve;
      }),
    );
    const { result } = hook();

    act(() => {
      result.current.start({ since: "s", expectEdits: 250 });
      result.current.start({ since: "s", expectEdits: 999 });
    });

    expect(api.rollback).toHaveBeenCalledTimes(1);
    expect(result.current.run).toMatchObject({ phase: "running", total: 250 });
    await act(async () => finish(portion(250, 0)));
    await waitFor(() => expect(result.current.run.phase).toBe("done"));
    expect(api.rollback).toHaveBeenCalledTimes(1);
  });

  it("goes on once for two presses of «Continue»", async () => {
    api.rollback
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(portion(250, 0));
    const { result } = hook();

    act(() => result.current.start({ since: "s", expectEdits: 250 }));
    await waitFor(() => expect(result.current.run.phase).toBe("stopped"));
    act(() => {
      result.current.resume();
      result.current.resume();
    });

    await waitFor(() => expect(result.current.run.phase).toBe("done"));
    expect(api.rollback).toHaveBeenCalledTimes(2);
    expect(api.rollback.mock.calls[1]?.[0]).toMatchObject({ expectEdits: 250 });
  });
});
