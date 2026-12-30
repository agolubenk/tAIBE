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

import CreateWorkspaceModal from "./create-workspace-modal";

type CreateResult = {
  data: { id: string } | null;
  error: { message: string } | null;
};

const list = vi.fn(async () => ({ data: [] }));
const create = vi.fn<(input: unknown) => Promise<CreateResult>>();
const setActive = vi.fn(async () => ({}));
const navigate = vi.fn();
const toastError = vi.fn();

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigate,
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    organization: {
      list: () => list(),
      create: (input: unknown) => create(input),
      setActive: () => setActive(),
    },
  },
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
  return render(<CreateWorkspaceModal open onClose={vi.fn()} />, { wrapper });
}

function fillName(value: string) {
  fireEvent.change(
    screen.getByPlaceholderText(
      "common:modals.createWorkspace.namePlaceholder",
    ),
    { target: { value } },
  );
}

function submit() {
  fireEvent.submit(document.querySelector("form") as HTMLFormElement);
}

beforeEach(() => {
  list.mockResolvedValue({ data: [] });
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("CreateWorkspaceModal", () => {
  it("submits the workspace once while the request is in flight", async () => {
    let finish!: (value: CreateResult) => void;
    create.mockReturnValue(
      new Promise<CreateResult>((resolve) => {
        finish = resolve;
      }),
    );

    renderModal();
    fillName("Alpha");
    submit();
    submit();

    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(
      screen.getByText("common:modals.createWorkspace.createButton"),
    ).toBeDisabled();

    finish({ data: { id: "ws-1" }, error: null });
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
  });

  it("allows another submission after a server error", async () => {
    create
      .mockResolvedValueOnce({ data: null, error: { message: "boom" } })
      .mockResolvedValueOnce({ data: { id: "ws-2" }, error: null });

    renderModal();
    fillName("Alpha");
    submit();

    await vi.waitFor(() => expect(toastError).toHaveBeenCalledOnce());

    submit();

    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  });
});
