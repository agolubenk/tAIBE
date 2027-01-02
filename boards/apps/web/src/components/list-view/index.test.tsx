import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { DragEndEvent } from "@dnd-kit/core";
import { HttpError } from "@/lib/http-error";
import { toast } from "@/lib/toast";
import useBulkSelectionStore from "@/store/bulk-selection";
import type { ProjectWithTasks } from "@/types/project";
import ListView from "./index";
const m = vi.hoisted(() => ({
  props: {} as {
    sensors?: unknown[];
    onDragEnd?: (event: DragEndEvent) => void;
  },
  archive: {} as {
    onConfirm?: () => Promise<void> | void;
    disabled?: boolean;
    open?: boolean;
    pending?: boolean;
    taskCount?: number;
  },
  mutate: vi.fn(),
  reorder: vi.fn(),
  setQueryData: vi.fn(),
  getQueryData: vi.fn(),
  setProject: vi.fn(),
  canonical: null as unknown as ProjectWithTasks,
  mutationOptions: null as unknown as {
    onError?: (
      error: unknown,
      variables: {
        projectId: string;
        tasks: { id: string; position: number; status?: string }[];
      },
      context?: { previousBoard: ProjectWithTasks },
    ) => void;
  },
}));
vi.mock("@dnd-kit/core", async (original) => ({
  ...(await original<typeof import("@dnd-kit/core")>()),
  DndContext: (props: typeof m.props & { children: React.ReactNode }) => {
    m.props = props;
    return props.children;
  },
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({
    setQueryData: m.setQueryData,
    getQueryData: m.getQueryData,
    getQueryState: () => undefined,
    invalidateQueries: vi.fn(),
  }),
  useMutation: (options: typeof m.mutationOptions) => {
    m.mutationOptions = options;
    return { mutate: m.reorder, isPending: false };
  },
}));
vi.mock("@kaneo/libs", () => ({ client: {} }));
vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) =>
      options?.count !== undefined ? `${key}:${options.count}` : key,
  }),
}));
vi.mock("@/hooks/mutations/task/use-update-task", () => ({
  useUpdateTask: () => ({ mutateAsync: m.mutate }),
}));
vi.mock("@/store/project", () => ({
  default: Object.assign(
    () => ({ project: m.canonical, setProject: m.setProject }),
    { getState: () => ({ project: m.canonical }) },
  ),
}));
vi.mock("./task-row", () => ({ default: () => null }));
vi.mock("../bulk-selection/bulk-toolbar", () => ({ default: () => null }));
vi.mock("../shared/modals/create-task-modal", () => ({ default: () => null }));
vi.mock("../shared/modals/archive-tasks-modal", () => ({
  ArchiveTasksModal: (props: typeof m.archive) => {
    m.archive = props;
    return null;
  },
}));
beforeEach(() => {
  m.mutate.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  m.canonical = null as unknown as ProjectWithTasks;
  m.getQueryData.mockReset();
  m.mutate.mockReset();
  m.mutationOptions = null as unknown as typeof m.mutationOptions;
});
it("disables keyboard sensors and rejects drag completion on a partial board", () => {
  const project = {
    id: "p",
    workspaceId: "w",
    columns: [
      {
        id: "todo",
        slug: "todo",
        name: "To do",
        tasks: [
          { id: "a", position: 0 },
          { id: "b", position: 1 },
        ],
      },
    ],
    plannedTasks: [],
    archivedTasks: [],
  } as unknown as ProjectWithTasks;
  const { rerender } = render(<ListView project={project} />);
  expect(m.props.sensors?.length).toBeGreaterThan(0);
  rerender(<ListView project={project} disableDragDrop />);
  expect(m.props.sensors).toEqual([]);
  act(() =>
    m.props.onDragEnd?.({
      active: { id: "a" },
      over: { id: "b" },
    } as DragEndEvent),
  );
  expect(m.mutate).not.toHaveBeenCalled();
  expect(m.setProject).not.toHaveBeenCalled();
});

it("blocks archive-all during pagination or errors, including an already-open confirmation", async () => {
  const column = {
    id: "done",
    name: "Done",
    slug: "done",
    isFinal: true,
    tasks: [{ id: "a" }],
  };
  const project = {
    id: "p",
    workspaceId: "w",
    columns: [column],
    plannedTasks: [],
    archivedTasks: [],
  } as unknown as ProjectWithTasks;
  const { rerender } = render(<ListView project={project} />);
  fireEvent.click(screen.getByTitle(/archiveAllTooltip/));
  const complete = {
    ...project,
    columns: [
      {
        ...project.columns[0],
        tasks: [...project.columns[0].tasks, { id: "b" }],
      },
    ],
  } as unknown as ProjectWithTasks;
  rerender(<ListView project={complete} disableCollectionActions />);
  expect(screen.getByTitle(/archiveAllTooltip/).hasAttribute("disabled")).toBe(
    true,
  );
  expect(m.archive.disabled).toBe(true);
  await act(async () => {
    await m.archive.onConfirm?.();
  });
  expect(m.mutate).not.toHaveBeenCalled();
  expect(m.setProject).not.toHaveBeenCalled();
  rerender(<ListView project={complete} />);
  expect(m.archive.taskCount).toBe(2);
  await act(async () => {
    await m.archive.onConfirm?.();
  });
  expect(m.mutate).toHaveBeenCalledTimes(2);
  expect(m.setProject).toHaveBeenCalledOnce();
});

it("keeps a refused card in the list and reports only the archived count", async () => {
  const refused = await HttpError.fromResponse({
    status: 409,
    text: async () =>
      JSON.stringify({
        message:
          "permanent: a permanent question does not change status: remove its category first",
        code: "CONFLICT",
        reason: "permanent",
      }),
  });
  m.mutate.mockImplementation(async (task: { id: string }) => {
    if (task.id === "c") throw refused;
    return task;
  });
  const column = {
    id: "done",
    name: "Done",
    slug: "done",
    isFinal: true,
    tasks: [{ id: "a" }, { id: "b" }, { id: "c" }],
  };
  const project = {
    id: "p",
    workspaceId: "w",
    columns: [column],
    plannedTasks: [],
    archivedTasks: [],
  } as unknown as ProjectWithTasks;
  render(<ListView project={project} />);
  fireEvent.click(screen.getByTitle(/archiveAllTooltip/));
  await act(async () => {
    await m.archive.onConfirm?.();
  });
  expect(m.mutate).toHaveBeenCalledTimes(3);
  expect(m.setProject).toHaveBeenCalledOnce();
  const saved = m.setProject.mock.calls[0]?.[0] as ProjectWithTasks;
  expect(saved.columns[0]?.tasks.map((task) => task.id)).toEqual(["c"]);
  expect(toast.success).toHaveBeenCalledWith(
    "tasks:archive.success:2",
    expect.anything(),
  );
  expect(toast.error).toHaveBeenCalledWith(
    "tasks:card.permanence.errors.permanent",
  );
});

const fourCards = (visible: string[]) => {
  const all = [
    { id: "a", status: "todo", position: 0 },
    { id: "b", status: "todo", position: 1 },
    { id: "c", status: "todo", position: 2 },
    { id: "d", status: "todo", position: 3 },
  ];
  const column = { id: "todo", slug: "todo", name: "To do", tasks: all };
  return {
    canonical: {
      id: "p",
      workspaceId: "w",
      columns: [column],
      plannedTasks: [],
      archivedTasks: [],
    } as unknown as ProjectWithTasks,
    filtered: {
      id: "p",
      workspaceId: "w",
      columns: [
        {
          ...column,
          tasks: all.filter((task) => visible.includes(task.id)),
        },
      ],
      plannedTasks: [],
      archivedTasks: [],
    } as unknown as ProjectWithTasks,
  };
};

it("keeps hidden cards in order when a card is dragged in a filtered list", () => {
  const { canonical, filtered } = fourCards(["b", "d"]);
  m.canonical = canonical;
  m.getQueryData.mockReturnValue(canonical);
  render(<ListView project={filtered} />);
  act(() =>
    m.props.onDragEnd?.({
      active: { id: "d" },
      over: { id: "b" },
    } as DragEndEvent),
  );
  const saved = m.setQueryData.mock.calls.at(-1)?.[1] as ProjectWithTasks;
  const tasks = saved.columns[0].tasks;
  expect(tasks.map((task) => task.id)).toEqual(["a", "d", "b", "c"]);
  expect(tasks.map((task) => task.position)).toEqual([0, 1, 2, 3]);
  expect(tasks.findIndex((t) => t.id === "a")).toBeLessThan(
    tasks.findIndex((t) => t.id === "c"),
  );
  expect(m.reorder).toHaveBeenCalledOnce();
  expect(m.mutate).not.toHaveBeenCalled();
});

it("archives only visible cards from a filtered list and keeps hidden ones", async () => {
  const tasks = ["a", "b", "c", "d"].map((id, position) => ({
    id,
    status: "done",
    position,
  }));
  const column = {
    id: "done",
    slug: "done",
    name: "Done",
    isFinal: true,
    tasks,
  };
  const canonical = {
    id: "p",
    workspaceId: "w",
    columns: [column],
    plannedTasks: [],
    archivedTasks: [],
  } as unknown as ProjectWithTasks;
  const filtered = {
    ...canonical,
    columns: [
      {
        ...column,
        tasks: tasks.filter((task) => ["b", "d"].includes(task.id)),
      },
    ],
  } as unknown as ProjectWithTasks;
  m.canonical = canonical;
  render(<ListView project={filtered} />);
  fireEvent.click(screen.getByTitle(/archiveAllTooltip/));
  await act(async () => {
    await m.archive.onConfirm?.();
  });
  expect(m.mutate.mock.calls.map((call) => call[0].id)).toEqual(["b", "d"]);
  const saved = m.setProject.mock.calls.at(-1)?.[0] as ProjectWithTasks;
  expect(saved.columns[0].tasks.map((task) => task.id)).toEqual(["a", "c"]);
});

it("returns the board to the previous order when the reorder is refused", () => {
  const { canonical, filtered } = fourCards(["b", "d"]);
  m.canonical = canonical;
  m.getQueryData.mockReturnValue(canonical);
  render(<ListView project={filtered} />);
  act(() =>
    m.props.onDragEnd?.({
      active: { id: "d" },
      over: { id: "b" },
    } as DragEndEvent),
  );
  const moved = m.setQueryData.mock.calls.at(-1)?.[1] as ProjectWithTasks;
  const request = m.reorder.mock.calls[0][0];
  m.getQueryData.mockReturnValue(moved);
  m.setQueryData.mockClear();
  m.setProject.mockClear();
  act(() =>
    m.mutationOptions.onError?.(new Error("refused"), request, {
      previousBoard: canonical,
    }),
  );
  const restored = m.setQueryData.mock.calls.at(-1)?.[1] as ProjectWithTasks;
  expect(restored.columns[0].tasks.map((task) => task.id)).toEqual([
    "a",
    "b",
    "c",
    "d",
  ]);
  expect(restored.columns[0].tasks.map((task) => task.position)).toEqual([
    0, 1, 2, 3,
  ]);
  expect(m.setProject).toHaveBeenCalledWith(restored);
});

it("sends each card once when archive is confirmed twice before the answer", async () => {
  let answer!: () => void;
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  m.mutate.mockReturnValue(held);
  const column = {
    id: "done",
    name: "Done",
    slug: "done",
    isFinal: true,
    tasks: [{ id: "a" }, { id: "b" }],
  } as unknown as ProjectWithTasks["columns"][number];
  const project = {
    id: "p",
    workspaceId: "w",
    columns: [column],
    plannedTasks: [],
    archivedTasks: [],
  } as unknown as ProjectWithTasks;
  render(<ListView project={project} />);
  fireEvent.click(screen.getByTitle(/archiveAllTooltip/));
  const confirm = m.archive.onConfirm;
  await act(async () => {
    void confirm?.();
    void confirm?.();
  });
  expect(m.mutate).toHaveBeenCalledTimes(2);
  expect(m.archive.open).toBe(true);
  expect(m.archive.pending).toBe(true);
  await act(async () => {
    void m.archive.onConfirm?.();
  });
  expect(m.mutate).toHaveBeenCalledTimes(2);

  await act(async () => answer());
  expect(m.archive.open).toBe(false);
  expect(m.archive.pending).toBe(false);
  expect(toast.success).toHaveBeenCalledOnce();
});

it("drops the selection when the page is left (TB-345)", () => {
  const leftProject = {
    id: "p1",
    workspaceId: "w1",
    columns: [
      { id: "todo", slug: "todo", name: "To do", tasks: [{ id: "a" }] },
    ],
    plannedTasks: [],
    archivedTasks: [],
  } as unknown as ProjectWithTasks;
  const { unmount } = render(<ListView project={leftProject} />);
  act(() => {
    useBulkSelectionStore.getState().selectTask("a");
  });
  expect(useBulkSelectionStore.getState().selectedTaskIds.size).toBe(1);

  unmount();
  expect(useBulkSelectionStore.getState().selectedTaskIds.size).toBe(0);
  expect(useBulkSelectionStore.getState().isSelectMode).toBe(false);
});
