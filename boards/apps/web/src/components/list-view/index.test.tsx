import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { DragEndEvent } from "@dnd-kit/core";
import type { TaskReorder } from "@/fetchers/task/reorder-tasks";
import type { ProjectWithTasks } from "@/types/project";
import ListView from "./index";
const m = vi.hoisted(() => ({
  props: {} as {
    sensors?: unknown[];
    onDragEnd?: (event: DragEndEvent) => void;
  },
  archive: {} as {
    onConfirm?: () => void;
    disabled?: boolean;
    taskCount?: number;
  },
  mutate: vi.fn(),
  reorder: vi.fn(),
  setProject: vi.fn(),
  canonical: undefined as ProjectWithTasks | undefined,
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
    getQueryData: () => m.canonical,
    setQueryData: vi.fn(),
    invalidateQueries: vi.fn(),
  }),
  useMutation: () => ({ mutate: m.reorder, isPending: false }),
}));
vi.mock("@kaneo/libs", () => ({ client: {} }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/lib/toast", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/hooks/mutations/task/use-update-task", () => ({
  useUpdateTask: () => ({ mutate: m.mutate }),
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
afterEach(() => {
  cleanup();
  m.canonical = undefined;
  vi.clearAllMocks();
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
  expect(m.reorder).not.toHaveBeenCalled();
  expect(m.setProject).not.toHaveBeenCalled();
});

it("moves filtered list cards in canonical state and sends one ordering mutation", () => {
  const columns = [
    {
      id: "todo",
      slug: "todo",
      name: "To do",
      tasks: [
        { id: "a", status: "todo", position: 0 },
        { id: "hidden", status: "todo", position: 1 },
        { id: "b", status: "todo", position: 2 },
      ],
    },
  ];
  const canonical = {
    id: "p",
    workspaceId: "w",
    columns,
    plannedTasks: [],
    archivedTasks: [],
  } as unknown as ProjectWithTasks;
  m.canonical = canonical;
  const filtered = {
    ...canonical,
    columns: [
      {
        ...columns[0],
        tasks: columns[0].tasks.filter((task) => task.id !== "hidden"),
      },
    ],
  } as unknown as ProjectWithTasks;
  render(<ListView project={filtered} />);
  act(() =>
    m.props.onDragEnd?.({
      active: { id: "a" },
      over: { id: "b" },
    } as DragEndEvent),
  );
  expect(
    m.setProject.mock.calls[0][0].columns[0].tasks.map(
      (task: { id: string }) => task.id,
    ),
  ).toEqual(["hidden", "b", "a"]);
  expect(m.mutate).not.toHaveBeenCalled();
  expect(m.reorder).toHaveBeenCalledOnce();
  const request = m.reorder.mock.calls[0][0] as TaskReorder & {
    previousBoard: ProjectWithTasks;
  };
  expect(request.tasks).toEqual([
    { id: "hidden", position: 0 },
    { id: "b", position: 1 },
    { id: "a", position: 2 },
  ]);
});

it("blocks archive-all during pagination or errors, including an already-open confirmation", () => {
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
  act(() => m.archive.onConfirm?.());
  expect(m.mutate).not.toHaveBeenCalled();
  expect(m.setProject).not.toHaveBeenCalled();
  rerender(<ListView project={complete} />);
  expect(m.archive.taskCount).toBe(2);
  act(() => m.archive.onConfirm?.());
  expect(m.mutate).toHaveBeenCalledTimes(2);
  expect(m.setProject).toHaveBeenCalledOnce();
});
