import {
  QueryClient,
  QueryClientProvider,
  onlineManager,
} from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { toast } from "@/lib/toast";
import type Task from "@/types/task";
import { useUpdateTask } from "./mutations/task/use-update-task";
import { useCollectionStatusUpdate } from "./use-collection-status-update";

const updateTask = vi.hoisted(() => vi.fn());

vi.mock("@/fetchers/task/update-task", () => ({ default: updateTask }));
vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const copy = {
  success: (count: number) => `archived:${count}`,
  error: "tasks:archive.error",
};

const task = (id: string): Task => ({
  id,
  title: id,
  number: 1,
  description: "",
  status: "in-progress",
  priority: "medium",
  startDate: null,
  dueDate: null,
  position: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  userId: null,
  assigneeId: null,
  assigneeName: null,
  projectId: "project-1",
});

function renderHookWithClient<T>(hook: () => T) {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return renderHook(hook, { wrapper });
}

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.clearAllMocks();
  updateTask.mockReset();
});

describe("useCollectionStatusUpdate offline", () => {
  it("reports the refusal offline and stops updating instead of waiting for the network", async () => {
    onlineManager.setOnline(false);
    updateTask.mockRejectedValue(new TypeError("Failed to fetch"));
    const tasks = [task("a"), task("b")];
    const { result } = renderHookWithClient(() => useCollectionStatusUpdate());

    let outcome: Awaited<
      ReturnType<typeof result.current.updateCollection>
    > | null = null;
    await act(async () => {
      outcome = await result.current.updateCollection(tasks, "archived", copy);
    });

    expect(outcome).toEqual({ updated: [], refused: tasks });
    expect(toast.error).toHaveBeenCalledWith("tasks:archive.error");
    expect(toast.success).not.toHaveBeenCalled();
    expect(result.current.isUpdating).toBe(false);
  });

  it("sends one request per card when run again after the network returns", async () => {
    onlineManager.setOnline(false);
    updateTask.mockRejectedValue(new TypeError("Failed to fetch"));
    const tasks = [task("a"), task("b")];
    const { result } = renderHookWithClient(() => useCollectionStatusUpdate());

    await act(async () => {
      await result.current.updateCollection(tasks, "archived", copy);
    });
    expect(result.current.isUpdating).toBe(false);
    updateTask.mockReset();
    updateTask.mockResolvedValue({});
    onlineManager.setOnline(true);
    vi.clearAllMocks();

    let outcome: Awaited<
      ReturnType<typeof result.current.updateCollection>
    > | null = null;
    await act(async () => {
      outcome = await result.current.updateCollection(tasks, "to-do", copy);
    });

    expect(
      updateTask.mock.calls.map(([id, sent]) => [id, sent.status]),
    ).toEqual([
      ["a", "to-do"],
      ["b", "to-do"],
    ]);
    expect(outcome).toEqual({ updated: tasks, refused: [] });
    expect(toast.success).toHaveBeenCalledWith("archived:2", {
      icon: undefined,
    });
    expect(result.current.isUpdating).toBe(false);
  });
});

describe("useUpdateTask offline", () => {
  it("keeps pausing the plain mutation for other callers", async () => {
    onlineManager.setOnline(false);
    updateTask.mockResolvedValue({});
    const { result } = renderHookWithClient(() => useUpdateTask());

    act(() => {
      result.current.mutate(task("a"));
    });

    await waitFor(() => expect(result.current.isPaused).toBe(true));
    expect(updateTask).not.toHaveBeenCalled();
  });
});
