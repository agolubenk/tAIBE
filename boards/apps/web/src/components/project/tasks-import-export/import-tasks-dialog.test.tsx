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
import { ImportTasksDialog } from "./import-tasks-dialog";

const mocks = vi.hoisted(() => ({
  importTasks: vi.fn(),
  invalidateQueries: vi.fn(),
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

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
  useIsMutating: () => 0,
}));

vi.mock("@/hooks/mutations/task/use-import-tasks", () => ({
  default: () => ({ mutateAsync: mocks.importTasks, isPending: false }),
  importTasksMutationKey: (projectId: string) => ["task", "import", projectId],
}));

vi.mock("@/lib/toast", () => ({ toast: mocks.toast }));

vi.mock("@/components/ui/dialog", () => {
  const PassThrough = ({ children }: { children?: ReactNode }) => (
    <>{children}</>
  );
  return {
    Dialog: PassThrough,
    DialogPopup: PassThrough,
    DialogHeader: PassThrough,
    DialogTitle: PassThrough,
    DialogDescription: PassThrough,
    DialogPanel: PassThrough,
    DialogFooter: PassThrough,
    DialogClose: PassThrough,
  };
});

function jsonFile() {
  return new File(['{"tasks":[]}'], "tasks.json", {
    type: "application/json",
  });
}

function dropZone() {
  return screen.getByText("settings:tasksImportExport.dropHint")
    .parentElement as HTMLElement;
}

function renderDialog() {
  return render(
    <ImportTasksDialog projectId="project-1" open onOpenChange={vi.fn()} />,
  );
}

describe("ImportTasksDialog", () => {
  beforeEach(() => {
    mocks.importTasks.mockReset();
    mocks.invalidateQueries.mockReset();
    for (const fn of Object.values(mocks.toast)) fn.mockReset();
    mocks.toast.loading.mockReturnValue("loading-id");
  });

  afterEach(() => {
    cleanup();
  });

  it("ignores a second drop while an import is still running", async () => {
    let resolveImport: (value: unknown) => void = () => {};
    mocks.importTasks.mockReturnValue(
      new Promise((resolve) => {
        resolveImport = resolve;
      }),
    );

    renderDialog();

    fireEvent.drop(dropZone(), { dataTransfer: { files: [jsonFile()] } });
    fireEvent.drop(dropZone(), { dataTransfer: { files: [jsonFile()] } });

    await vi.waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(1));
    expect(dropZone()).toHaveAttribute("aria-busy", "true");

    // jsdom ignores pointer-events, so the class is checked by name: with it the
    // zone gets no drag events and the browser opens the dropped file.
    expect(dropZone()).not.toHaveClass("pointer-events-none");
    expect(fireEvent.dragOver(dropZone())).toBe(false);
    expect(
      fireEvent.drop(dropZone(), { dataTransfer: { files: [jsonFile()] } }),
    ).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.importTasks).toHaveBeenCalledTimes(1);

    resolveImport({ results: { successful: 1, failed: 0 } });
    await Promise.resolve();
  });

  it("dismisses the loading toast by its id after a successful import", async () => {
    mocks.importTasks.mockResolvedValue({
      results: { successful: 1, failed: 0 },
    });

    renderDialog();
    fireEvent.drop(dropZone(), { dataTransfer: { files: [jsonFile()] } });

    await vi.waitFor(() =>
      expect(mocks.toast.success).toHaveBeenCalledWith(
        "settings:tasksImportExport.importSuccess",
        expect.anything(),
      ),
    );
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["tasks", "project-1"],
    });
    expect(mocks.toast.dismiss).toHaveBeenCalledWith("loading-id");
  });

  it("dismisses the loading toast by its id after a failed import", async () => {
    mocks.importTasks.mockRejectedValue(new Error("network"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    renderDialog();
    fireEvent.drop(dropZone(), { dataTransfer: { files: [jsonFile()] } });

    await vi.waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(
        "settings:tasksImportExport.importError",
      ),
    );
    expect(mocks.toast.dismiss).toHaveBeenCalledWith("loading-id");
  });

  it("allows another import after a failed one", async () => {
    mocks.importTasks
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce({
        results: { successful: 0, failed: 0 },
      });

    renderDialog();

    fireEvent.drop(dropZone(), { dataTransfer: { files: [jsonFile()] } });
    await vi.waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());

    fireEvent.drop(dropZone(), { dataTransfer: { files: [jsonFile()] } });
    await vi.waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(2));
  });
});
