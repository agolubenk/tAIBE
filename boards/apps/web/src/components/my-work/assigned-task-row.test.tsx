import { cleanup, render, screen } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { AssignedTask } from "@/fetchers/task/get-assigned-tasks";
import { AssignedTaskRow } from "./assigned-task-row";

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: PropsWithChildren) => <a href="/task">{children}</a>,
}));

const task = (permanence: AssignedTask["permanence"]): AssignedTask => ({
  id: "t-1",
  projectId: "p-1",
  number: 12,
  title: "Restore the backup",
  status: "to-do",
  statusName: "To Do",
  statusIcon: null,
  priority: "medium",
  dueDate: null,
  projectName: "Boards",
  projectSlug: "TB",
  projectIcon: null,
  labels: [],
  permanence,
});

afterEach(cleanup);

// TB-45 rule 4: a permanent question is not on any board; «My tasks» shows it
// with its category.
describe("AssignedTaskRow", () => {
  it("shows the category of a permanent question", () => {
    render(<AssignedTaskRow task={task("periodic")} workspaceId="w" />);
    expect(
      screen.getByText("tasks:card.permanence.category.periodic"),
    ).toBeTruthy();
  });

  it("shows no category for an ordinary card", () => {
    render(<AssignedTaskRow task={task(null)} workspaceId="w" />);
    expect(screen.queryByText(/tasks:card\.permanence\.category/)).toBeNull();
  });
});
