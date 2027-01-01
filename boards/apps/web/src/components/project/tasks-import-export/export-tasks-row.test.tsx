import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import type { ProjectWithTasks } from "@/types/project";
import { ExportTasksRow } from "./export-tasks-row";

const mocks = vi.hoisted(() => ({
  exportTasks: vi.fn(),
  saveAs: vi.fn(),
  toast: {
    loading: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
  },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("file-saver", () => ({ saveAs: mocks.saveAs }));

vi.mock("@/hooks/mutations/task/use-export-tasks", () => ({
  default: () => ({ mutateAsync: mocks.exportTasks, isPending: false }),
}));

vi.mock("@/components/settings/settings-row", () => ({
  SettingsRow: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/lib/toast", () => ({ toast: mocks.toast }));

const project = { id: "project-1", slug: "project" } as ProjectWithTasks;

function renderRow() {
  return render(<ExportTasksRow project={project} />);
}

function clickExport() {
  fireEvent.click(screen.getByText("settings:tasksImportExport.export"));
}

describe("ExportTasksRow", () => {
  beforeEach(() => {
    mocks.exportTasks.mockReset();
    mocks.saveAs.mockReset();
    for (const fn of Object.values(mocks.toast)) fn.mockReset();
    mocks.toast.loading.mockReturnValue("loading-id");
  });

  afterEach(() => {
    cleanup();
  });

  it("dismisses the loading toast by its id after a successful export", async () => {
    mocks.exportTasks.mockResolvedValue({ tasks: [] });

    renderRow();
    clickExport();

    await vi.waitFor(() =>
      expect(mocks.toast.success).toHaveBeenCalledWith(
        "settings:tasksImportExport.exportSuccess",
        expect.anything(),
      ),
    );
    expect(mocks.toast.dismiss).toHaveBeenCalledWith("loading-id");
  });

  it("dismisses the loading toast by its id after a failed export", async () => {
    mocks.exportTasks.mockRejectedValue(new Error("network"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    renderRow();
    clickExport();

    await vi.waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(
        "settings:tasksImportExport.exportError",
      ),
    );
    expect(mocks.toast.dismiss).toHaveBeenCalledWith("loading-id");
  });
});
