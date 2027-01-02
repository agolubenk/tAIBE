import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
import importTasks from "@/fetchers/task/import-tasks";
import { ImportTasksDialog } from "./import-tasks-dialog";

const mocks = vi.hoisted(() => ({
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

vi.mock("@/fetchers/task/import-tasks", () => ({
  default: vi.fn(),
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

const request = vi.mocked(importTasks);

function importResult(successful: number, failed: number) {
  return {
    results: { total: successful + failed, successful, failed, tasks: [] },
  };
}

function jsonFile() {
  return new File(['{"tasks":[]}'], "tasks.json", {
    type: "application/json",
  });
}

function dropZone() {
  return screen.getByText("settings:tasksImportExport.dropHint")
    .parentElement as HTMLElement;
}

function renderDialog(queryClient: QueryClient) {
  return render(
    <QueryClientProvider client={queryClient}>
      <ImportTasksDialog projectId="project-1" open onOpenChange={vi.fn()} />
    </QueryClientProvider>,
  );
}

describe("ImportTasksDialog across remounts", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    request.mockReset();
    for (const fn of Object.values(mocks.toast)) fn.mockReset();
    mocks.toast.loading.mockReturnValue("loading-id");
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  it("ignores a drop after the dialog was unmounted and mounted again mid-import", async () => {
    let resolveImport: (
      value: ReturnType<typeof importResult>,
    ) => void = () => {};
    request.mockReturnValue(
      new Promise((resolve) => {
        resolveImport = resolve;
      }),
    );

    const first = renderDialog(queryClient);
    fireEvent.drop(dropZone(), { dataTransfer: { files: [jsonFile()] } });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));

    first.unmount();

    renderDialog(queryClient);
    expect(dropZone()).toHaveAttribute("aria-busy", "true");
    expect(
      fireEvent.drop(dropZone(), { dataTransfer: { files: [jsonFile()] } }),
    ).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(request).toHaveBeenCalledTimes(1);

    resolveImport(importResult(1, 0));
    await vi.waitFor(() =>
      expect(mocks.toast.success).toHaveBeenCalledWith(
        "settings:tasksImportExport.importSuccess",
        expect.anything(),
      ),
    );
  });

  it("accepts a new import after the previous one succeeded", async () => {
    request.mockResolvedValue(importResult(1, 0));

    renderDialog(queryClient);
    fireEvent.drop(dropZone(), { dataTransfer: { files: [jsonFile()] } });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(mocks.toast.success).toHaveBeenCalled());

    fireEvent.drop(dropZone(), { dataTransfer: { files: [jsonFile()] } });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  });
});
