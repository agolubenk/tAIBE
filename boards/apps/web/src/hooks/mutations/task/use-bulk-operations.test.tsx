import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import deleteTask from "@/fetchers/task/delete-task";
import { HttpError } from "@/lib/http-error";
import { useBulkOperations } from "./use-bulk-operations";

vi.mock("@/fetchers/task/delete-task", () => ({
  default: vi.fn(),
}));
vi.mock("@/fetchers/task/bulk-operation", () => ({
  default: vi.fn(),
}));

let queryClient: QueryClient;

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

beforeEach(() => {
  queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  vi.clearAllMocks();
});

describe("useBulkOperations.bulkDelete", () => {
  it("waits for every request and reports deleted and failed ids", async () => {
    vi.mocked(deleteTask).mockImplementation(async (id: string) => {
      if (id === "task-500") throw new HttpError(500, "boom");
      if (id === "task-404") throw new HttpError(404, "not found");
      return { id } as never;
    });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    const { result } = renderHook(() => useBulkOperations(), {
      wrapper: Wrapper,
    });

    const outcome = await act(() =>
      result.current.bulkDelete(["task-ok", "task-404", "task-500"]),
    );

    expect(outcome).toEqual({
      deletedIds: ["task-ok", "task-404"],
      failedIds: ["task-500"],
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["tasks"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["projects"] });
  });

  it("refetches tasks even when every delete fails", async () => {
    vi.mocked(deleteTask).mockRejectedValue(new HttpError(500, "boom"));
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    const { result } = renderHook(() => useBulkOperations(), {
      wrapper: Wrapper,
    });

    await act(() => result.current.bulkDelete(["task-1"]));

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["tasks"] });
  });
});
