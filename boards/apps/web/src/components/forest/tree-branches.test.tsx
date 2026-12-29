import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { TreeBranches } from "./tree-branches";

afterEach(cleanup);

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@/lib/i18n/domain", () => ({
  getStatusDisplayLabel: (status: string, columnName?: string) =>
    columnName ? `own:${columnName}` : `label:${status}`,
}));

vi.mock("@/hooks/queries/forest/use-tree", () => ({
  default: () => ({
    isLoading: false,
    isError: false,
    data: {
      rootId: "root-1",
      truncated: false,
      branches: [
        {
          id: "root-1",
          parentId: null,
          depth: 0,
          number: 1,
          title: "Root",
          status: "to-do",
          statusName: "To Do",
          projectId: "project-1",
        },
        {
          id: "branch-1",
          parentId: "root-1",
          depth: 1,
          number: 2,
          title: "Branch",
          status: "qa-check",
          statusName: "QA Check",
          projectId: "project-1",
        },
        {
          id: "branch-2",
          parentId: "root-1",
          depth: 1,
          number: 3,
          title: "Second branch",
          status: "to-do",
          statusName: "To Do",
          projectId: "project-1",
        },
      ],
    },
  }),
}));

vi.mock("./forest-task-link", () => ({
  ForestTaskLink: ({ title }: { title: string }) => <span>{title}</span>,
}));

describe("TreeBranches (TB-228)", () => {
  it("shows a branch's status by its column name", () => {
    render(<TreeBranches workspaceId="workspace-1" rootId="root-1" />);

    expect(screen.getByText("own:QA Check")).toBeTruthy();
    expect(screen.getByText("own:To Do")).toBeTruthy();
  });
});
