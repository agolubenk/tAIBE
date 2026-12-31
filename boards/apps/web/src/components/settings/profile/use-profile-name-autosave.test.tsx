import { act, renderHook, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { useProfileNameAutosave } from "./use-profile-name-autosave";

const m = vi.hoisted(() => ({ update: vi.fn(), error: vi.fn() }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/hooks/mutations/use-update-user-profile", () => ({
  default: () => ({ mutateAsync: m.update }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: m.error },
}));

const refetchUser = vi.fn().mockResolvedValue(undefined);

describe("useProfileNameAutosave", () => {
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
      useProfileNameAutosave({ name: "Ivan", refetchUser }),
    );

    act(() => {
      result.current.setValue("name", "Ivan Petrov", { shouldDirty: true });
    });
    await waitFor(() => expect(m.update).toHaveBeenCalledTimes(1), {
      timeout: 3000,
    });

    act(() => {
      result.current.setValue("name", "Ivan Petrov 2", { shouldDirty: true });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
    });

    expect(result.current.getValues("name")).toBe("Ivan Petrov 2");

    await act(async () => {
      resolveSave();
    });

    await waitFor(() => expect(m.update).toHaveBeenCalledTimes(2), {
      timeout: 3000,
    });
    expect(m.update.mock.calls[1][0]).toEqual({ name: "Ivan Petrov 2" });
    expect(result.current.getValues("name")).toBe("Ivan Petrov 2");
  });

  it("sends the last edit when the page closes before the debounce", async () => {
    const { result, unmount } = renderHook(() =>
      useProfileNameAutosave({ name: "Ivan", refetchUser }),
    );
    await waitFor(() => expect(result.current.getValues("name")).toBe("Ivan"));

    act(() => {
      result.current.setValue("name", "Ivan Petrov", { shouldDirty: true });
    });
    unmount();

    await waitFor(() => expect(m.update).toHaveBeenCalledTimes(1), {
      timeout: 3000,
    });
    expect(m.update).toHaveBeenCalledWith({ name: "Ivan Petrov" });
  });
});
