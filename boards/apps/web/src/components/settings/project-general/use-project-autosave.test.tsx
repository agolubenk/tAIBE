import { act, cleanup, renderHook } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import type { ProjectWithTasks } from "@/types/project";
import { useProjectAutosave } from "./use-project-autosave";

const m = vi.hoisted(() => ({
  update: vi.fn(),
  invalidate: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: m.invalidate }),
}));
vi.mock("@/hooks/mutations/project/use-update-project", () => ({
  default: () => ({ mutateAsync: m.update }),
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
} as unknown as ProjectWithTasks;

const setup = () =>
  renderHook(() =>
    useProjectAutosave({ project, workspaceId: "w1", canEdit: true }),
  );

describe("useProjectAutosave (TB-351)", () => {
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

    act(() => result.current.form.setValue("name", "Альфа"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(m.update).toHaveBeenCalledTimes(1);

    act(() => result.current.form.setValue("name", "Альфа 2"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(m.update).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.form.getValues("name")).toBe("Альфа 2");
    expect(m.update).toHaveBeenCalledTimes(2);
    expect(m.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "Альфа 2" }),
    );
  });

  it("saves an edit made right before unmount", async () => {
    const { result, unmount } = setup();

    act(() => result.current.form.setValue("name", "Альфа"));
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.update).toHaveBeenCalledTimes(1);
    expect(m.update).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Альфа" }),
    );
  });

  it("keeps the text when the server rejects the save", async () => {
    m.update.mockRejectedValueOnce(new Error("boom"));
    const { result } = setup();

    act(() => result.current.form.setValue("name", "Альфа"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });

    expect(result.current.form.getValues("name")).toBe("Альфа");
    expect(m.toastError).toHaveBeenCalledWith("boom");
  });
});
