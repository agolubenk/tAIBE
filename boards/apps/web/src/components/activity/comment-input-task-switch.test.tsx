import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import CommentInput from "./comment-input";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/components/activity/comment-editor", () => ({
  default: ({
    value,
    onChange,
  }: {
    value: string;
    onChange?: (value: string) => void;
  }) => (
    <textarea
      aria-label="editor"
      value={value}
      onChange={(event) => onChange?.(event.target.value)}
    />
  ),
}));
vi.mock("@/hooks/mutations/comment/use-create-comment", () => ({
  default: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

afterEach(() => {
  cleanup();
});

describe("CommentInput", () => {
  it("drops the unsent draft when the task changes", () => {
    const { rerender } = render(
      <CommentInput taskId="task-a" projectId="project-1" />,
    );
    const editor = screen.getByLabelText("editor");
    fireEvent.change(editor, { target: { value: "draft for A" } });
    expect(editor).toHaveValue("draft for A");

    rerender(<CommentInput taskId="task-b" projectId="project-1" />);

    expect(screen.getByLabelText("editor")).toHaveValue("");
  });
});
