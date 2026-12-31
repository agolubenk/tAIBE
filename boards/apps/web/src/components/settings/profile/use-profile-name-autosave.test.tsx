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
  update: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/hooks/mutations/use-update-user-profile", () => ({
  default: () => ({ mutateAsync: m.update }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { error: m.toastError, success: vi.fn() },
}));

const setup = () => {
  const refetchUser = vi.fn().mockResolvedValue(undefined);
  const hook = renderHook(() => {
    const form = useProfileNameAutosave({ name: "Ivan", refetchUser });
    void form.formState.isDirty;
    return form;
  });
  return hook;
};

describe("useProfileNameAutosave (TB-351)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    m.update.mockReset();
    m.update.mockResolvedValue(undefined);
    m.toastError.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("keeps text typed during the request and sends it next", async () => {
    let resolveFirst!: () => void;
    m.update.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const { result } = setup();

    act(() => result.current.setValue("name", "Альфа", { shouldDirty: true }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(m.update).toHaveBeenCalledTimes(1);

    act(() =>
      result.current.setValue("name", "Альфа 2", { shouldDirty: true }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(m.update).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.getValues("name")).toBe("Альфа 2");
    expect(m.update).toHaveBeenCalledTimes(2);
    expect(m.update).toHaveBeenLastCalledWith({ name: "Альфа 2" });
  });

  it("saves an edit made right before unmount", async () => {
    const { result, unmount } = setup();

    act(() => result.current.setValue("name", "Альфа", { shouldDirty: true }));
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.update).toHaveBeenCalledTimes(1);
    expect(m.update).toHaveBeenCalledWith({ name: "Альфа" });
  });

  it("keeps the text when the server rejects the save", async () => {
    m.update.mockRejectedValueOnce(new Error("boom"));
    const { result } = setup();

    act(() => result.current.setValue("name", "Альфа", { shouldDirty: true }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(result.current.getValues("name")).toBe("Альфа");
    expect(m.toastError).toHaveBeenCalledWith("boom");
  });
});
