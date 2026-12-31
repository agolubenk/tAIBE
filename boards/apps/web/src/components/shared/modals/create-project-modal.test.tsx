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

import CreateProjectModal from "./create-project-modal";

const createProject = vi.fn<(input: unknown) => Promise<{ id: string }>>();
const navigate = vi.fn();
const toastError = vi.fn();

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  useNavigate: () => navigate,
}));

vi.mock("@/fetchers/project/create-project", () => ({
  default: (input: unknown) => createProject(input),
}));

vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "ws-1", name: "Workspace" } }),
}));

vi.mock("@/hooks/use-can-import", () => ({
  useCanImport: () => ({ canImport: false }),
}));

vi.mock("@/lib/toast", () => ({
  toast: {
    error: (...args: unknown[]) => toastError(...args),
    success: vi.fn(),
  },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: vi.fn() },
}));

function renderModal() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return render(<CreateProjectModal open onClose={vi.fn()} />, { wrapper });
}

function fillName(value: string) {
  fireEvent.change(
    screen.getByPlaceholderText("common:modals.createProject.projectName"),
    { target: { value } },
  );
}

function submit() {
  fireEvent.submit(document.querySelector("form") as HTMLFormElement);
}

beforeEach(() => {
  createProject.mockReset();
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("CreateProjectModal", () => {
  it("submits the project once while the request is in flight", async () => {
    let finish!: (value: { id: string }) => void;
    createProject.mockReturnValue(
      new Promise<{ id: string }>((resolve) => {
        finish = resolve;
      }),
    );

    renderModal();
    fillName("Alpha");
    submit();
    submit();

    await vi.waitFor(() => expect(createProject).toHaveBeenCalledTimes(1));
    expect(
      screen.getByText("common:modals.createProject.createButton"),
    ).toBeDisabled();

    finish({ id: "proj-1" });
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
  });

  it("allows another submission after a server error", async () => {
    createProject
      .mockRejectedValueOnce(new Error("key already taken"))
      .mockResolvedValueOnce({ id: "proj-2" });

    renderModal();
    fillName("Alpha");
    submit();

    await vi.waitFor(() => expect(toastError).toHaveBeenCalledOnce());

    submit();

    await vi.waitFor(() => expect(createProject).toHaveBeenCalledTimes(2));
  });
});
