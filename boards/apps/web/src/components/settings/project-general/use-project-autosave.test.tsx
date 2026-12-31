import { act, renderHook, waitFor } from "@testing-library/react";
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

const m = vi.hoisted(() => ({ update: vi.fn(), error: vi.fn() }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/hooks/mutations/project/use-update-project", () => ({
  default: () => ({ mutateAsync: m.update }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: m.error },
}));

const project = {
  id: "p1",
  name: "Alpha",
  slug: "alpha",
  description: "",
  icon: "Layout",
  isPublic: false,
} as ProjectWithTasks;

describe("useProjectAutosave", () => {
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
      useProjectAutosave({ project, workspaceId: "w1", canEdit: true }),
    );

    act(() => {
      result.current.form.setValue("name", "Beta", { shouldDirty: true });
    });
    await waitFor(() => expect(m.update).toHaveBeenCalledTimes(1), {
      timeout: 3000,
    });

    act(() => {
      result.current.form.setValue("name", "Beta 2", { shouldDirty: true });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    });

    expect(result.current.form.getValues("name")).toBe("Beta 2");

    await act(async () => {
      resolveSave();
    });

    await waitFor(() => expect(m.update).toHaveBeenCalledTimes(2), {
      timeout: 3000,
    });
    expect(m.update.mock.calls[1][0]).toMatchObject({
      id: "p1",
      name: "Beta 2",
    });
    expect(result.current.form.getValues("name")).toBe("Beta 2");
  });
});
