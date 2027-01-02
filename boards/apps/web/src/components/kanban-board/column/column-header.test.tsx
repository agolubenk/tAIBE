import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { HttpError } from "@/lib/http-error";
import { toast } from "@/lib/toast";
import type { ProjectWithTasks } from "@/types/project";
import { ColumnHeader } from "./column-header";
const m = vi.hoisted(() => ({
  project: undefined as ProjectWithTasks | undefined,
  archive: {} as {
    onConfirm?: () => Promise<void> | void;
    disabled?: boolean;
    open?: boolean;
    pending?: boolean;
    taskCount?: number;
  },
  mutate: vi.fn(),
  setProject: vi.fn(),
  createTaskModal: {} as { status?: string },
}));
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
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canUpdateTasks: () => true,
    canCreateTasks: () => true,
  }),
}));
vi.mock("@/store/project", () => ({
  default: Object.assign(
    () => ({ project: m.project, setProject: m.setProject }),
    { getState: () => ({ project: m.project }) },
  ),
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
beforeEach(() => {
  m.mutate.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  m.mutate.mockReset();
});
it("prevents archive confirmation while the board is partial and uses the completed column afterward", async () => {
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
  await act(async () => {
    await m.archive.onConfirm?.();
  });
  expect(m.mutate).not.toHaveBeenCalled();
  expect(m.setProject).not.toHaveBeenCalled();
  const complete = {
    ...column,
    tasks: [...column.tasks, { id: "b" }],
  } as typeof column;
  m.project = { ...m.project, columns: [complete] };
  rerender(<ColumnHeader column={complete} />);
  expect(m.archive.taskCount).toBe(2);
  await act(async () => {
    await m.archive.onConfirm?.();
  });
  expect(m.mutate).toHaveBeenCalledTimes(2);
  expect(m.setProject).toHaveBeenCalledOnce();
});

it("archives only the visible tasks of a filtered column and keeps the hidden ones in the store", async () => {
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
  await act(async () => {
    await m.archive.onConfirm?.();
  });
  expect(m.mutate).toHaveBeenCalledTimes(1);
  expect(m.mutate).toHaveBeenCalledWith({ id: "a", status: "archived" });
  expect(m.setProject).toHaveBeenCalledOnce();
  const saved = m.setProject.mock.calls[0]?.[0] as ProjectWithTasks;
  expect(saved.columns[0]?.tasks.map((task) => task.id)).toEqual(["b", "c"]);
});

it("keeps a refused card in the column and reports only the archived count", async () => {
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
  } as unknown as ProjectWithTasks["columns"][number];
  m.project = { id: "p", columns: [column] } as ProjectWithTasks;
  render(<ColumnHeader column={column} />);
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
  m.project = { id: "p", columns: [column] } as ProjectWithTasks;
  render(<ColumnHeader column={column} />);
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
