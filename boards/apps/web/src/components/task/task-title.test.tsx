import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { toast } from "@/lib/toast";
import TaskTitle from "./task-title";

const mocks = vi.hoisted(() => ({
  t: (key: string) => key,
  title: "Old title",
  mutateAsync: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.t }),
}));
vi.mock("@/hooks/queries/task/use-get-task", () => ({
  default: () => ({
    data: {
      id: "task-1",
      projectId: "project-1",
      title: mocks.title,
    },
  }),
}));
vi.mock("@/hooks/mutations/task/use-update-task-title", () => ({
  useUpdateTaskTitle: () => ({ mutateAsync: mocks.mutateAsync }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({ canUpdateTasks: () => true }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { error: vi.fn() },
}));

beforeEach(() => {
  mocks.title = "Old title";
  mocks.mutateAsync.mockReset();
  vi.mocked(toast.error).mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("TaskTitle save failures", () => {
  it("shows an error and keeps the typed title when the request fails", async () => {
    mocks.mutateAsync.mockRejectedValue(new Error("offline"));
    const view = render(<TaskTitle taskId="task-1" />);
    const textarea = view.container.querySelector("textarea");
    if (!textarea) throw new Error("title textarea not rendered");
    await waitFor(() => expect(textarea.value).toBe("Old title"));

    fireEvent.change(textarea, { target: { value: "New title" } });

    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledTimes(1), {
      timeout: 3000,
    });
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("tasks:detail.titleSaveFailed"),
    );
    expect(textarea.value).toBe("New title");
  });
});
