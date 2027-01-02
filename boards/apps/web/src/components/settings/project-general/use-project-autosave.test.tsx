import { act, cleanup, renderHook } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { useProjectAutosave } from "./use-project-autosave";

const m = vi.hoisted(() => ({
  updateProject: vi.fn(),
  toastError: vi.fn(),
  invalidateQueries: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: m.invalidateQueries }),
}));
vi.mock("@/hooks/mutations/project/use-update-project", () => ({
  default: () => ({ mutateAsync: m.updateProject }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { error: m.toastError, success: vi.fn() },
}));

const project = {
  id: "p1",
  name: "Alpha",
  slug: "alpha",
  description: "",
  icon: "Layout",
  isPublic: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  workspaceId: "w1",
  archivedTasks: [],
  columns: [],
  plannedTasks: [],
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("useProjectAutosave (TB-351)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.invalidateQueries.mockResolvedValue(undefined);
    m.updateProject.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("keeps text typed while a save is in flight and saves it next", async () => {
    vi.useFakeTimers();
    const first = deferred();
    m.updateProject
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useProjectAutosave({ project, workspaceId: "w1", canEdit: true }),
    );

    act(() => {
      result.current.form.setValue("name", "Альфа", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(m.updateProject).toHaveBeenCalledTimes(1);
    expect(m.updateProject.mock.calls[0]?.[0]).toMatchObject({ name: "Альфа" });

    act(() => {
      result.current.form.setValue("name", "Альфа 2", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });

    await act(async () => {
      first.resolve();
      await first.promise;
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.form.getValues("name")).toBe("Альфа 2");
    expect(m.updateProject).toHaveBeenCalledTimes(2);
    expect(m.updateProject.mock.calls[1]?.[0]).toMatchObject({
      name: "Альфа 2",
    });
  });

  it("keeps typed text when the response lands before the next debounce fires", async () => {
    vi.useFakeTimers();
    const first = deferred();
    m.updateProject
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);

    const savedProject = { ...project, name: "Альфа" };
    const { result, rerender } = renderHook(
      ({ current }: { current: typeof project }) =>
        useProjectAutosave({
          project: current,
          workspaceId: "w1",
          canEdit: true,
        }),
      { initialProps: { current: project } },
    );

    act(() => {
      result.current.form.setValue("name", "Альфа", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(m.updateProject).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.form.setValue("name", "Альфа 2", { shouldDirty: true });
    });
    await act(async () => {
      first.resolve();
      await first.promise;
      await vi.advanceTimersByTimeAsync(0);
    });
    rerender({ current: savedProject });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.form.getValues("name")).toBe("Альфа 2");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(m.updateProject).toHaveBeenCalledTimes(2);
    expect(m.updateProject.mock.calls[1]?.[0]).toMatchObject({
      name: "Альфа 2",
    });
  });

  it("sends an edit typed while a save is in flight when the page closes", async () => {
    vi.useFakeTimers();
    const first = deferred();
    m.updateProject
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);

    const { result, unmount } = renderHook(() =>
      useProjectAutosave({ project, workspaceId: "w1", canEdit: true }),
    );

    act(() => {
      result.current.form.setValue("name", "Альфа", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(m.updateProject).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.form.setValue("name", "Альфа 2", { shouldDirty: true });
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

    expect(m.updateProject).toHaveBeenCalledTimes(2);
    expect(m.updateProject.mock.calls[1]?.[0]).toMatchObject({
      name: "Альфа 2",
    });
    expect(m.invalidateQueries).not.toHaveBeenCalled();
  });

  it("does not save on unmount when the user cannot edit", async () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() =>
      useProjectAutosave({ project, workspaceId: "w1", canEdit: false }),
    );

    act(() => {
      result.current.form.setValue("name", "Альфа", { shouldDirty: true });
    });
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.updateProject).not.toHaveBeenCalled();
  });

  it("keeps the typed text when the server rejects the save", async () => {
    vi.useFakeTimers();
    m.updateProject.mockRejectedValueOnce(new Error("boom"));

    const { result } = renderHook(() =>
      useProjectAutosave({ project, workspaceId: "w1", canEdit: true }),
    );

    act(() => {
      result.current.form.setValue("name", "Альфа", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });

    expect(m.toastError).toHaveBeenCalledWith("boom");
    expect(result.current.form.getValues("name")).toBe("Альфа");

    m.updateProject.mockResolvedValue(undefined);
    act(() => {
      result.current.form.setValue("name", "Альфа 2", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(m.updateProject).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "Альфа 2" }),
    );
  });

  it("sends the new name together with a queued description edit", async () => {
    vi.useFakeTimers();
    const first = deferred();
    m.updateProject
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useProjectAutosave({ project, workspaceId: "w1", canEdit: true }),
    );

    act(() => {
      result.current.form.setValue("name", "Beta", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(m.updateProject).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.form.setValue("description", "Brief", {
        shouldDirty: true,
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });

    await act(async () => {
      first.resolve();
      await first.promise;
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.updateProject).toHaveBeenCalledTimes(2);
    expect(m.updateProject.mock.calls[1]?.[0]).toMatchObject({
      name: "Beta",
      slug: "alpha",
      description: "Brief",
    });
  });

  it("keeps the saved name when a later save updates only the description", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() =>
      useProjectAutosave({ project, workspaceId: "w1", canEdit: true }),
    );

    act(() => {
      result.current.form.setValue("name", "Beta", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(m.updateProject).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.form.setValue("description", "Brief", {
        shouldDirty: true,
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });

    expect(m.updateProject).toHaveBeenCalledTimes(2);
    expect(m.updateProject.mock.calls[1]?.[0]).toMatchObject({
      name: "Beta",
      description: "Brief",
    });
  });
});
