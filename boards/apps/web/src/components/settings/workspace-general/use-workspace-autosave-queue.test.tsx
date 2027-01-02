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
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const renderAutosave = () =>
  renderHook(() =>
    useWorkspaceAutosave({
      workspaceId: "w1",
      name: "Alpha",
      description: "",
      canEdit: true,
    }),
  );

const debounce = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
};

describe("useWorkspaceAutosave queues a reverted value during a save (TB-369)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    m.updateWorkspace.mockReset().mockResolvedValue(undefined);
    m.invalidateQueries.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("sends the value reverted to the saved one while the first save is in flight", async () => {
    const first = deferred();
    m.updateWorkspace
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);

    const { result } = renderAutosave();
    act(() => {
      result.current.setValue("name", "Beta", { shouldDirty: true });
    });
    await debounce();
    expect(m.updateWorkspace).toHaveBeenCalledTimes(1);
    expect(m.updateWorkspace.mock.calls[0]?.[0]).toMatchObject({
      name: "Beta",
    });

    act(() => {
      result.current.setValue("name", "Alpha", { shouldDirty: true });
    });
    await debounce();

    await act(async () => {
      first.resolve();
      await first.promise;
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.updateWorkspace).toHaveBeenCalledTimes(2);
    expect(m.updateWorkspace.mock.calls[1]?.[0]).toMatchObject({
      name: "Alpha",
    });
    expect(result.current.getValues("name")).toBe("Alpha");
  });

  it("sends the last typed value when edits queue up during a save", async () => {
    const first = deferred();
    m.updateWorkspace
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);

    const { result } = renderAutosave();
    act(() => {
      result.current.setValue("name", "Beta", { shouldDirty: true });
    });
    await debounce();

    act(() => {
      result.current.setValue("name", "Gamma", { shouldDirty: true });
    });
    await debounce();
    act(() => {
      result.current.setValue("name", "Alpha", { shouldDirty: true });
    });
    await debounce();

    await act(async () => {
      first.resolve();
      await first.promise;
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.updateWorkspace).toHaveBeenCalledTimes(2);
    expect(m.updateWorkspace.mock.calls[1]?.[0]).toMatchObject({
      name: "Alpha",
    });
    expect(result.current.getValues("name")).toBe("Alpha");
  });

  it("skips the queued save when the reverted value is already on the server", async () => {
    const first = deferred();
    m.updateWorkspace
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);

    const { result } = renderAutosave();
    act(() => {
      result.current.setValue("name", "Beta", { shouldDirty: true });
    });
    await debounce();

    act(() => {
      result.current.setValue("name", "Alpha", { shouldDirty: true });
    });
    await debounce();
    act(() => {
      result.current.setValue("name", "Beta", { shouldDirty: true });
    });
    await debounce();

    await act(async () => {
      first.resolve();
      await first.promise;
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.updateWorkspace).toHaveBeenCalledTimes(1);
    expect(result.current.getValues("name")).toBe("Beta");
  });

  it("drains the queued edit after the first save fails", async () => {
    const first = deferred();
    m.updateWorkspace
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);

    const { result } = renderAutosave();
    act(() => {
      result.current.setValue("name", "Beta", { shouldDirty: true });
    });
    await debounce();
    act(() => {
      result.current.setValue("name", "Gamma", { shouldDirty: true });
    });
    await debounce();

    await act(async () => {
      first.reject(new Error("offline"));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.updateWorkspace).toHaveBeenCalledTimes(2);
    expect(m.updateWorkspace.mock.calls[1]?.[0]).toMatchObject({
      name: "Gamma",
    });
  });

  it("does not validate or queue the reset echo while the save is finishing", async () => {
    const invalidation = deferred();
    m.invalidateQueries.mockReturnValueOnce(invalidation.promise);

    const { result } = renderAutosave();
    const trigger = vi.spyOn(result.current, "trigger");
    act(() => {
      result.current.setValue("name", "Beta", { shouldDirty: true });
    });
    await debounce();
    expect(m.updateWorkspace).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveBeenCalledTimes(1);

    await debounce();
    expect(trigger).toHaveBeenCalledTimes(1);

    await act(async () => {
      invalidation.resolve();
      await invalidation.promise;
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.updateWorkspace).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveBeenCalledTimes(1);
  });
});
