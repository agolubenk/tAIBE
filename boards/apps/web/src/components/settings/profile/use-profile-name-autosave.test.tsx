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
  });
});
