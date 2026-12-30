import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { ProjectWithTasks } from "@/types/project";
import { ColumnHeader } from "./column-header";
const m = vi.hoisted(() => ({
  project: undefined as ProjectWithTasks | undefined,
  archive: {} as {
    onConfirm?: () => void;
    disabled?: boolean;
    taskCount?: number;
  },
  mutate: vi.fn(),
  setProject: vi.fn(),
  createTaskModal: {} as { status?: string },
}));
vi.mock("@/hooks/mutations/task/use-update-task", () => ({
  useUpdateTask: () => ({ mutate: m.mutate }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canUpdateTasks: () => true,
    canCreateTasks: () => true,
  }),
}));
vi.mock("@/store/project", () => ({
  default: () => ({ project: m.project, setProject: m.setProject }),
}));
vi.mock("@/components/shared/modals/create-task-modal", () => ({
  default: (props: { status?: string }) => {
    m.createTaskModal = props;
    return null;
  },
}));
vi.mock("../../shared/modals/archive-tasks-modal", () => ({
  ArchiveTasksModal: (props: typeof m.archive) => {
    m.archive = props;
    return null;
  },
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it("prevents archive confirmation while the board is partial and uses the completed column afterward", () => {
  const column = {
    id: "done",
    name: "Done",
    slug: "done",
    isFinal: true,
    tasks: [{ id: "a" }],
  } as unknown as ProjectWithTasks["columns"][number];
  m.project = { id: "p", columns: [column] } as ProjectWithTasks;
  const { rerender } = render(<ColumnHeader column={column} />);
  fireEvent.click(screen.getByTitle(/archiveAllTooltip/));
  rerender(<ColumnHeader column={column} disableCollectionActions />);
  expect(screen.getByTitle(/archiveAllTooltip/).hasAttribute("disabled")).toBe(
    true,
  );
  expect(m.archive.disabled).toBe(true);
  act(() => m.archive.onConfirm?.());
  expect(m.mutate).not.toHaveBeenCalled();
  expect(m.setProject).not.toHaveBeenCalled();
  const complete = {
    ...column,
    tasks: [...column.tasks, { id: "b" }],
  } as typeof column;
  m.project = { ...m.project, columns: [complete] };
  rerender(<ColumnHeader column={complete} />);
  expect(m.archive.taskCount).toBe(2);
  act(() => m.archive.onConfirm?.());
  expect(m.mutate).toHaveBeenCalledTimes(2);
  expect(m.setProject).toHaveBeenCalledOnce();
});

it("archives only the visible tasks of a filtered column and keeps the hidden ones in the store", () => {
  const allTasks = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const visibleColumn = {
    id: "done",
    name: "Done",
    slug: "done",
    isFinal: true,
    tasks: [allTasks[0]],
  } as unknown as ProjectWithTasks["columns"][number];
  m.project = {
    id: "p",
    columns: [{ ...visibleColumn, tasks: allTasks }],
  } as ProjectWithTasks;
  render(<ColumnHeader column={visibleColumn} />);
  fireEvent.click(screen.getByTitle(/archiveAllTooltip/));
  expect(m.archive.taskCount).toBe(1);
  act(() => m.archive.onConfirm?.());
  expect(m.mutate).toHaveBeenCalledTimes(1);
  expect(m.mutate).toHaveBeenCalledWith({ id: "a", status: "archived" });
  expect(m.setProject).toHaveBeenCalledOnce();
  const saved = m.setProject.mock.calls[0]?.[0] as ProjectWithTasks;
  expect(saved.columns[0]?.tasks.map((task) => task.id)).toEqual(["b", "c"]);
});

it("passes the column slug as the new task status, not the column id", () => {
  const column = {
    id: "col-1",
    name: "Doing",
    slug: "doing",
    isFinal: false,
    tasks: [],
  } as unknown as ProjectWithTasks["columns"][number];
  m.project = { id: "p", columns: [column] } as ProjectWithTasks;
  render(<ColumnHeader column={column} />);
  fireEvent.click(screen.getByTitle(/kanban.addTask/));
  expect(m.createTaskModal.status).toBe("doing");
});
