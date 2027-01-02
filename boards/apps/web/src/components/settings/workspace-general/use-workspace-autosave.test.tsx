import { act, cleanup, renderHook } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { useWorkspaceAutosave } from "./use-workspace-autosave";

const m = vi.hoisted(() => ({
  updateWorkspace: vi.fn(),
  toastError: vi.fn(),
  invalidateQueries: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: m.invalidateQueries }),
}));
vi.mock("@/hooks/mutations/workspace/use-update-workspace", () => ({
  default: () => ({ mutateAsync: m.updateWorkspace }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { error: m.toastError, success: vi.fn() },
}));

const options = {
  workspaceId: "w1",
  name: "Studio",
  description: "",
  canEdit: true,
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("useWorkspaceAutosave (TB-351)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.invalidateQueries.mockResolvedValue(undefined);
    m.updateWorkspace.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("keeps text typed while a save is in flight and saves it next", async () => {
    vi.useFakeTimers();
    const first = deferred();
    m.updateWorkspace
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);

    const { result } = renderHook(() => useWorkspaceAutosave(options));

    act(() => {
      result.current.setValue("name", "Альфа", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(m.updateWorkspace).toHaveBeenCalledTimes(1);
    expect(m.updateWorkspace.mock.calls[0]?.[0]).toEqual({
      workspaceId: "w1",
      name: "Альфа",
    });

    act(() => {
      result.current.setValue("name", "Альфа 2", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    await act(async () => {
      first.resolve();
      await first.promise;
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.getValues("name")).toBe("Альфа 2");
    expect(m.updateWorkspace).toHaveBeenCalledTimes(2);
    expect(m.updateWorkspace.mock.calls[1]?.[0]).toEqual({
      workspaceId: "w1",
      name: "Альфа 2",
    });
  });

  it("saves an edit made just before leaving the page", async () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useWorkspaceAutosave(options));

    act(() => {
      result.current.setValue("name", "Studio North", { shouldDirty: true });
    });
    unmount();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.updateWorkspace).toHaveBeenCalledWith({
      workspaceId: "w1",
      name: "Studio North",
    });
    expect(m.invalidateQueries).not.toHaveBeenCalled();
  });

  it("does not resend an edit that is already being saved when leaving", async () => {
    vi.useFakeTimers();
    const first = deferred();
    m.updateWorkspace.mockReturnValueOnce(first.promise);

    const { result, unmount } = renderHook(() => useWorkspaceAutosave(options));

    act(() => {
      result.current.setValue("name", "Альфа", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(m.updateWorkspace).toHaveBeenCalledTimes(1);

    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    await act(async () => {
      first.resolve();
      await first.promise;
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.updateWorkspace).toHaveBeenCalledTimes(1);
  });

  it("keeps typed text when the response lands before the next debounce fires", async () => {
    vi.useFakeTimers();
    const first = deferred();
    m.updateWorkspace
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);

    const { result, rerender } = renderHook(
      ({ name }: { name: string }) =>
        useWorkspaceAutosave({ ...options, name }),
      { initialProps: { name: "Studio" } },
    );

    act(() => {
      result.current.setValue("name", "Альфа", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(m.updateWorkspace).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.setValue("name", "Альфа 2", { shouldDirty: true });
    });
    await act(async () => {
      first.resolve();
      await first.promise;
      await vi.advanceTimersByTimeAsync(0);
    });
    rerender({ name: "Альфа" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.getValues("name")).toBe("Альфа 2");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(m.updateWorkspace).toHaveBeenCalledTimes(2);
    expect(m.updateWorkspace.mock.calls[1]?.[0]).toEqual({
      workspaceId: "w1",
      name: "Альфа 2",
    });
  });

  it("sends an edit typed while a save is in flight when the page closes", async () => {
    vi.useFakeTimers();
    const first = deferred();
    m.updateWorkspace
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);

    const { result, unmount } = renderHook(() => useWorkspaceAutosave(options));

    act(() => {
      result.current.setValue("name", "Альфа", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(m.updateWorkspace).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.setValue("name", "Альфа 2", { shouldDirty: true });
    });
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      first.resolve();
      await first.promise;
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.updateWorkspace).toHaveBeenCalledTimes(2);
    expect(m.updateWorkspace.mock.calls[1]?.[0]).toEqual({
      workspaceId: "w1",
      name: "Альфа 2",
    });
    expect(m.invalidateQueries).not.toHaveBeenCalled();
  });

  it("does not save on unmount when the user cannot edit", async () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() =>
      useWorkspaceAutosave({ ...options, canEdit: false }),
    );

    act(() => {
      result.current.setValue("name", "Studio North", { shouldDirty: true });
    });
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.updateWorkspace).not.toHaveBeenCalled();
  });

  it("keeps the typed text when the server rejects the save", async () => {
    vi.useFakeTimers();
    m.updateWorkspace.mockRejectedValueOnce(new Error("boom"));

    const { result } = renderHook(() => useWorkspaceAutosave(options));

    act(() => {
      result.current.setValue("name", "Studio North", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(m.toastError).toHaveBeenCalledWith("boom");
    expect(result.current.getValues("name")).toBe("Studio North");
  });
});
