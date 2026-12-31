import { act, renderHook, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { useWorkspaceAutosave } from "./use-workspace-autosave";

const m = vi.hoisted(() => ({ update: vi.fn(), error: vi.fn() }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/hooks/mutations/workspace/use-update-workspace", () => ({
  default: () => ({ mutateAsync: m.update }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: m.error },
}));

describe("useWorkspaceAutosave", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    m.update.mockResolvedValue(undefined);
  });

  it("keeps text typed during the request and sends it after the answer", async () => {
    let resolveSave: () => void = () => {};
    m.update.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );

    const { result } = renderHook(() =>
      useWorkspaceAutosave({
        workspaceId: "w1",
        name: "Studio",
        description: "",
        canEdit: true,
      }),
    );

    act(() => {
      result.current.setValue("name", "Studio North", { shouldDirty: true });
    });
    await waitFor(() => expect(m.update).toHaveBeenCalledTimes(1), {
      timeout: 3000,
    });

    act(() => {
      result.current.setValue("name", "Studio North 2", {
        shouldDirty: true,
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
    });

    expect(result.current.getValues("name")).toBe("Studio North 2");

    await act(async () => {
      resolveSave();
    });

    await waitFor(() => expect(m.update).toHaveBeenCalledTimes(2), {
      timeout: 3000,
    });
    expect(m.update.mock.calls[1][0]).toMatchObject({
      workspaceId: "w1",
      name: "Studio North 2",
    });
    expect(result.current.getValues("name")).toBe("Studio North 2");
  });

  it("sends the last edit when the page closes before the debounce", async () => {
    const { result, unmount } = renderHook(() =>
      useWorkspaceAutosave({
        workspaceId: "w1",
        name: "Studio",
        description: "",
        canEdit: true,
      }),
    );
    await waitFor(() =>
      expect(result.current.getValues("name")).toBe("Studio"),
    );

    act(() => {
      result.current.setValue("name", "Studio North", { shouldDirty: true });
    });
    unmount();

    await waitFor(() => expect(m.update).toHaveBeenCalledTimes(1), {
      timeout: 3000,
    });
    expect(m.update).toHaveBeenCalledWith({
      workspaceId: "w1",
      name: "Studio North",
    });
  });
});
