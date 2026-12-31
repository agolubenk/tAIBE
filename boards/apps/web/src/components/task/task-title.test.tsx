import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import TaskTitle from "./task-title";

const mocks = vi.hoisted(() => ({
  t: (key: string) => key,
  tasks: new Map<string, Record<string, unknown>>(),
  mutateAsync: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.t }),
}));
vi.mock("@/hooks/queries/task/use-get-task", () => ({
  default: (taskId: string) => ({ data: mocks.tasks.get(taskId) }),
}));
vi.mock("@/hooks/mutations/task/use-update-task-title", () => ({
  useUpdateTaskTitle: () => ({ mutateAsync: mocks.mutateAsync }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({ canUpdateTasks: () => true }),
}));

const taskA = {
  id: "task-a",
  projectId: "project-1",
  title: "Title A",
};
const taskB = {
  id: "task-b",
  projectId: "project-1",
  title: "Title B",
};

describe("TaskTitle", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    mocks.tasks.clear();
    mocks.mutateAsync.mockReset();
  });

  it("saves a pending edit to the task it was typed on after switching tasks", async () => {
    vi.useFakeTimers();
    mocks.tasks.set("task-a", taskA);
    mocks.tasks.set("task-b", taskB);

    const { container, rerender } = render(<TaskTitle taskId="task-a" />);
    const textarea = container.querySelector("textarea");
    if (!textarea) throw new Error("title textarea not rendered");

    fireEvent.change(textarea, { target: { value: "New A" } });
    rerender(<TaskTitle taskId="task-b" />);

    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    expect(mocks.mutateAsync).toHaveBeenCalledTimes(1);
    expect(mocks.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ id: "task-a", title: "New A" }),
    );
  });
});
