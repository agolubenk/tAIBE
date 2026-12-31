import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { toast } from "@/lib/toast";
import { useBulkActions } from "./use-bulk-actions";

const mocks = vi.hoisted(() => ({
  bulkDelete: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key} ${JSON.stringify(params)}` : key,
  }),
}));
vi.mock("@/hooks/mutations/task/use-bulk-operations", () => ({
  useBulkOperations: () => ({
    bulkDelete: mocks.bulkDelete,
    isDeleting: false,
  }),
}));
vi.mock("@/hooks/queries/label/use-get-labels-by-workspace", () => ({
  default: () => ({ data: [] }),
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "workspace-1" } }),
}));
vi.mock("@/hooks/queries/workspace-users/use-get-project-members", () => ({
  default: () => ({ data: [] }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canUpdateTasks: () => true,
    canDeleteTasks: () => true,
    canAssignTasks: () => true,
    canUpdateLabels: () => true,
  }),
}));
vi.mock("@/lib/forest-refusal", () => ({
  refusalWords: () => undefined,
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: mocks.success, error: mocks.error },
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("useBulkActions delete", () => {
  it("reports partial deletion and keeps only the failed tasks selected", async () => {
    mocks.bulkDelete.mockResolvedValue({
      deletedIds: ["task-1", "task-2"],
      failedIds: ["task-3"],
    });
    const clearSelection = vi.fn();
    const setSelection = vi.fn();

    const { result } = renderHook(() =>
      useBulkActions(
        new Set(["task-1", "task-2", "task-3"]),
        clearSelection,
        setSelection,
      ),
    );

    await act(async () => {
      await result.current.deleteConfirm.confirm();
    });

    expect(mocks.bulkDelete).toHaveBeenCalledWith([
      "task-1",
      "task-2",
      "task-3",
    ]);
    expect(toast.error).toHaveBeenCalledWith(
      'tasks:bulk.deletePartial {"deleted":2,"failed":1}',
    );
    expect(setSelection).toHaveBeenCalledWith(["task-3"]);
    expect(clearSelection).not.toHaveBeenCalled();
    expect(result.current.deleteConfirm.open).toBe(false);
  });

  it("clears the selection when every task is deleted", async () => {
    mocks.bulkDelete.mockResolvedValue({
      deletedIds: ["task-1", "task-2"],
      failedIds: [],
    });
    const clearSelection = vi.fn();
    const setSelection = vi.fn();

    const { result } = renderHook(() =>
      useBulkActions(
        new Set(["task-1", "task-2"]),
        clearSelection,
        setSelection,
      ),
    );

    await act(async () => {
      await result.current.deleteConfirm.confirm();
    });

    expect(toast.success).toHaveBeenCalledWith(
      'tasks:bulk.deleteSuccess {"count":2}',
      { icon: expect.anything() },
    );
    expect(clearSelection).toHaveBeenCalled();
    expect(setSelection).not.toHaveBeenCalled();
  });

  it("keeps the selection and reports an error when every delete fails", async () => {
    mocks.bulkDelete.mockResolvedValue({
      deletedIds: [],
      failedIds: ["task-1"],
    });
    const clearSelection = vi.fn();
    const setSelection = vi.fn();

    const { result } = renderHook(() =>
      useBulkActions(new Set(["task-1"]), clearSelection, setSelection),
    );

    await act(async () => {
      await result.current.deleteConfirm.confirm();
    });

    expect(toast.error).toHaveBeenCalledWith("tasks:bulk.deleteError");
    expect(clearSelection).not.toHaveBeenCalled();
    expect(setSelection).not.toHaveBeenCalled();
  });
});
