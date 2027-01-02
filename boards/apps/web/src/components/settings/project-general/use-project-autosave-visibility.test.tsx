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

const m = vi.hoisted(() => ({ updateProject: vi.fn() }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: async () => undefined }),
}));
vi.mock("@/hooks/mutations/project/use-update-project", () => ({
  default: () => ({ mutateAsync: m.updateProject }),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// The page still holds the project as it was before someone closed it.
const stalePublicProject = {
  id: "p1",
  name: "Alpha",
  slug: "alpha",
  description: "",
  icon: "Layout",
  isPublic: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  workspaceId: "w1",
  archivedTasks: [],
  columns: [],
  plannedTasks: [],
};

const renderAutosave = () =>
  renderHook(() =>
    useProjectAutosave({
      project: stalePublicProject,
      workspaceId: "w1",
      canEdit: true,
    }),
  );
const debounce = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(800);
  });

describe("useProjectAutosave keeps the visibility out (TB-368)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    m.updateProject.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  // Sequences A (own stale cache) and B (another person closed it): the page
  // is in the same state, a project loaded as public.
  it("saves a new name without isPublic", async () => {
    const { result } = renderAutosave();
    act(() => {
      result.current.form.setValue("name", "Beta", { shouldDirty: true });
    });
    await debounce();

    expect(m.updateProject).toHaveBeenCalledTimes(1);
    expect(m.updateProject.mock.calls[0]?.[0]).toMatchObject({ name: "Beta" });
    expect(m.updateProject.mock.calls[0]?.[0]).not.toHaveProperty("isPublic");
  });

  // Sequence C: the edit waits for a slow save and goes out after the page
  // has closed.
  it("sends a queued edit without isPublic", async () => {
    let reject!: (error: Error) => void;
    m.updateProject.mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    const { result, unmount } = renderAutosave();
    act(() => {
      result.current.form.setValue("name", "Beta", { shouldDirty: true });
    });
    await debounce();
    act(() => {
      result.current.form.setValue("name", "Gamma", { shouldDirty: true });
    });
    await debounce();
    unmount();
    await act(async () => {
      reject(new Error("offline"));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.updateProject).toHaveBeenCalledTimes(2);
    expect(m.updateProject.mock.calls[1]?.[0]).toMatchObject({ name: "Gamma" });
    expect(m.updateProject.mock.calls[1]?.[0]).not.toHaveProperty("isPublic");
  });

  // Sequence C after a successful first save: the page still holds the stale
  // project when the queued edit goes out.
  it("sends a queued edit without isPublic after the first save succeeds", async () => {
    let resolve!: () => void;
    m.updateProject.mockReturnValueOnce(
      new Promise<void>((done) => {
        resolve = done;
      }),
    );
    const { result, unmount } = renderAutosave();
    act(() => {
      result.current.form.setValue("name", "Beta", { shouldDirty: true });
    });
    await debounce();
    act(() => {
      result.current.form.setValue("name", "Gamma", { shouldDirty: true });
    });
    await debounce();
    unmount();
    await act(async () => {
      resolve();
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(m.updateProject).toHaveBeenCalledTimes(2);
    expect(m.updateProject.mock.calls[1]?.[0]).toMatchObject({ name: "Gamma" });
    expect(m.updateProject.mock.calls[1]?.[0]).not.toHaveProperty("isPublic");
  });
});
