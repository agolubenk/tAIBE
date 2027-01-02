import { act, cleanup, renderHook } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { useProfileNameAutosave } from "./use-profile-name-autosave";

const m = vi.hoisted(() => ({
  updateProfile: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/hooks/mutations/use-update-user-profile", () => ({
  default: () => ({ mutateAsync: m.updateProfile }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { error: m.toastError, success: vi.fn() },
}));

const refetchUser = vi.fn().mockResolvedValue(undefined);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("useProfileNameAutosave (TB-351)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.updateProfile.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("keeps text typed while a save is in flight and saves it next", async () => {
    vi.useFakeTimers();
    const first = deferred();
    m.updateProfile
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useProfileNameAutosave({ name: "Andrew", refetchUser }),
    );

    act(() => {
      result.current.setValue("name", "Альфа", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(m.updateProfile).toHaveBeenCalledTimes(1);
    expect(m.updateProfile).toHaveBeenCalledWith({ name: "Альфа" });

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
    expect(m.updateProfile).toHaveBeenCalledTimes(2);
    expect(m.updateProfile.mock.calls[1]?.[0]).toEqual({ name: "Альфа 2" });
  });

  it("saves an edit made just before leaving the page", async () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() =>
      useProfileNameAutosave({ name: "Andrew", refetchUser }),
    );

    act(() => {
      result.current.setValue("name", "Andrew 2", { shouldDirty: true });
    });
    unmount();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.updateProfile).toHaveBeenCalledWith({ name: "Andrew 2" });
    expect(refetchUser).not.toHaveBeenCalled();
  });

  it("does not resend an edit that is already being saved when leaving", async () => {
    vi.useFakeTimers();
    const first = deferred();
    m.updateProfile.mockReturnValueOnce(first.promise);

    const { result, unmount } = renderHook(() =>
      useProfileNameAutosave({ name: "Andrew", refetchUser }),
    );

    act(() => {
      result.current.setValue("name", "Альфа", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(m.updateProfile).toHaveBeenCalledTimes(1);

    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    await act(async () => {
      first.resolve();
      await first.promise;
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.updateProfile).toHaveBeenCalledTimes(1);
  });

  it("keeps typed text when the response lands before the next debounce fires", async () => {
    vi.useFakeTimers();
    const first = deferred();
    m.updateProfile
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);

    const { result, rerender } = renderHook(
      ({ name }: { name: string }) =>
        useProfileNameAutosave({ name, refetchUser }),
      { initialProps: { name: "Andrew" } },
    );

    act(() => {
      result.current.setValue("name", "Альфа", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(m.updateProfile).toHaveBeenCalledTimes(1);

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
    expect(m.updateProfile).toHaveBeenCalledTimes(2);
    expect(m.updateProfile.mock.calls[1]?.[0]).toEqual({ name: "Альфа 2" });
  });

  it("sends an edit typed while a save is in flight when the page closes", async () => {
    vi.useFakeTimers();
    const first = deferred();
    m.updateProfile
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);

    const { result, unmount } = renderHook(() =>
      useProfileNameAutosave({ name: "Andrew", refetchUser }),
    );

    act(() => {
      result.current.setValue("name", "Альфа", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(m.updateProfile).toHaveBeenCalledTimes(1);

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

    expect(m.updateProfile).toHaveBeenCalledTimes(2);
    expect(m.updateProfile.mock.calls[1]?.[0]).toEqual({ name: "Альфа 2" });
    expect(refetchUser).not.toHaveBeenCalled();
  });

  it("keeps the typed text when the server rejects the save", async () => {
    vi.useFakeTimers();
    m.updateProfile.mockRejectedValueOnce(new Error("boom"));

    const { result } = renderHook(() =>
      useProfileNameAutosave({ name: "Andrew", refetchUser }),
    );

    act(() => {
      result.current.setValue("name", "Andrew 2", { shouldDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(m.toastError).toHaveBeenCalledWith("boom");
    expect(result.current.getValues("name")).toBe("Andrew 2");
  });
});
