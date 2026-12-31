import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import CommentInput from "./comment-input";

const mocks = vi.hoisted(() => ({
  t: (key: string) => key,
  createComment: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.t }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/hooks/mutations/comment/use-create-comment", () => ({
  default: () => ({ mutateAsync: mocks.createComment, isPending: false }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock("@/components/shortcuts/shortcut-keys", () => ({
  ShortcutKeys: () => null,
}));
vi.mock("@/components/activity/comment-editor", () => ({
  default: ({
    value,
    onChange,
  }: {
    value: string;
    onChange: (v: string) => void;
  }) => (
    <textarea
      data-testid="comment-editor"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));

describe("CommentInput", () => {
  afterEach(() => {
    cleanup();
    mocks.createComment.mockReset();
  });

  it("drops a draft when the card changes", () => {
    const { getByTestId, rerender } = render(
      <CommentInput taskId="task-a" projectId="project-1" />,
    );
    const editor = getByTestId("comment-editor") as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "draft for A" } });
    expect(editor.value).toBe("draft for A");

    rerender(<CommentInput taskId="task-b" projectId="project-1" />);

    expect((getByTestId("comment-editor") as HTMLTextAreaElement).value).toBe(
      "",
    );
  });
});
