import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import CommentInput from "./comment-input";

const { createCommentMock } = vi.hoisted(() => ({
  createCommentMock: vi.fn(),
}));

vi.mock("@/hooks/mutations/comment/use-create-comment", () => ({
  default: () => ({
    mutateAsync: createCommentMock,
    isPending: false,
  }),
}));

vi.mock("@/components/activity/comment-editor", () => ({
  default: ({
    value,
    onChange,
    onSubmitShortcut,
  }: {
    value: string;
    onChange: (value: string) => void;
    onSubmitShortcut?: () => void;
  }) => (
    <div>
      <textarea
        aria-label="editor"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      <button type="button" onClick={() => onSubmitShortcut?.()}>
        shortcut
      </button>
    </div>
  ),
}));

vi.mock("@/components/shortcuts/shortcut-keys", () => ({
  ShortcutKeys: () => null,
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  TooltipProvider: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));

vi.mock("@/lib/toast", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderCommentInput() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <CommentInput taskId="task-1" />
    </QueryClientProvider>,
  );
}

function typeComment(text: string) {
  fireEvent.change(screen.getByLabelText("editor"), {
    target: { value: text },
  });
}

describe("CommentInput", () => {
  beforeEach(() => {
    createCommentMock.mockReset();
  });

  afterEach(cleanup);

  it("sends only one request when submitted twice while pending", async () => {
    const first = deferred();
    createCommentMock.mockReturnValueOnce(first.promise);
    renderCommentInput();
    typeComment("hello");

    fireEvent.click(screen.getByText("shortcut"));
    fireEvent.click(screen.getByText("shortcut"));

    expect(createCommentMock).toHaveBeenCalledTimes(1);

    first.resolve();
    await waitFor(() => expect(createCommentMock).toHaveBeenCalledTimes(1));
  });

  it("keeps text typed while the request was pending", async () => {
    const first = deferred();
    createCommentMock.mockReturnValueOnce(first.promise);
    renderCommentInput();
    typeComment("first");

    fireEvent.click(screen.getByText("shortcut"));
    typeComment("first and more");
    first.resolve();

    await waitFor(() => expect(createCommentMock).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByLabelText("editor")).toHaveValue("first and more"),
    );
  });

  it("clears the field after a successful send", async () => {
    createCommentMock.mockResolvedValueOnce(undefined);
    renderCommentInput();
    typeComment("hello");

    fireEvent.click(screen.getByText("shortcut"));

    await waitFor(() =>
      expect(screen.getByLabelText("editor")).toHaveValue(""),
    );
  });

  it("keeps text and allows resubmitting after a server failure", async () => {
    createCommentMock.mockRejectedValueOnce(new Error("boom"));
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    renderCommentInput();
    typeComment("hello");

    fireEvent.click(screen.getByText("shortcut"));

    await waitFor(() => expect(createCommentMock).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByLabelText("editor")).toHaveValue("hello"),
    );

    createCommentMock.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByText("shortcut"));

    await waitFor(() => expect(createCommentMock).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByLabelText("editor")).toHaveValue(""),
    );
    consoleError.mockRestore();
  });
});
