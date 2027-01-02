import { act, cleanup, fireEvent, render } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import type Task from "@/types/task";
import TaskTitle from "./task-title";

const mocks = vi.hoisted(() => ({
  tasks: new Map<string, Task>(),
  mutateAsync: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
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
vi.mock("@/hooks/use-auto-grow-textarea", () => ({
  useAutoGrowTextarea: () => ({ current: null }),
}));

beforeEach(() => {
  vi.useFakeTimers();
  mocks.mutateAsync.mockResolvedValue({});
  mocks.tasks.set("task-a", {
    id: "task-a",
    title: "Title A",
    projectId: "project-1",
  } as Task);
  mocks.tasks.set("task-b", {
    id: "task-b",
    title: "Title B",
    projectId: "project-1",
  } as Task);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  mocks.tasks.clear();
});

describe("TaskTitle", () => {
  it("saves a pending title edit to the task it was typed on", async () => {
    const { rerender } = render(<TaskTitle taskId="task-a" />);
    const textarea = document.querySelector(
      '[data-task-action="title"]',
    ) as HTMLTextAreaElement;

    fireEvent.change(textarea, { target: { value: "New A" } });
    rerender(<TaskTitle taskId="task-b" />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });

    expect(mocks.mutateAsync).toHaveBeenCalledTimes(1);
    expect(mocks.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ id: "task-a", title: "New A" }),
    );
  });
});
