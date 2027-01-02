import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { ArchiveTasksModal } from "./archive-tasks-modal";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
afterEach(cleanup);

// The answers never arrive here: `pending` stays true (offline, TB-343).
const renderPending = () => {
  const onClose = vi.fn();
  const onConfirm = vi.fn();
  render(
    <ArchiveTasksModal
      open
      pending
      onClose={onClose}
      onConfirm={onConfirm}
      taskCount={2}
    />,
  );
  return { onClose, onConfirm };
};

it("closes on Escape while the server does not answer", () => {
  const { onClose } = renderPending();
  fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });
  expect(onClose).toHaveBeenCalledOnce();
});

it("closes on Cancel but does not confirm again while the server does not answer", () => {
  const { onClose, onConfirm } = renderPending();
  const confirm = screen.getByRole("button", { name: "tasks:actions.archive" });
  expect(confirm).toBeDisabled();
  fireEvent.click(confirm);
  expect(onConfirm).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: "common:actions.cancel" }),
  );
  expect(onClose).toHaveBeenCalledOnce();
});
