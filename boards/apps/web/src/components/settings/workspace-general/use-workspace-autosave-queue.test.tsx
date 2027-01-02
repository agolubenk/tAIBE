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

const m = vi.hoisted(() => ({ updateWorkspace: vi.fn() }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: async () => undefined }),
}));
vi.mock("@/hooks/mutations/workspace/use-update-workspace", () => ({
  default: () => ({ mutateAsync: m.updateWorkspace }),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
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
});
