import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { useRelationPickerStore } from "./task-relation-picker-store";
import TaskRelations from "./task-relations";

const mocks = vi.hoisted(() => ({
  relations: [] as Array<Record<string, unknown>>,
  projectData: undefined as unknown,
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/hooks/queries/task-relation/use-get-task-relations", () => ({
  default: () => ({ data: mocks.relations }),
}));
vi.mock("@/hooks/queries/task/use-get-tasks", () => ({
  useGetTasks: () => ({ data: mocks.projectData }),
}));
vi.mock("@/hooks/queries/project/use-get-project", () => ({
  default: () => ({ data: { id: "project-1", slug: "PRJ" } }),
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "workspace-1" } }),
}));
vi.mock(
  "@/hooks/queries/workspace-users/use-get-active-workspace-users",
  () => ({
    useGetActiveWorkspaceUsers: () => ({ data: { members: [] } }),
  }),
);
vi.mock("@/hooks/queries/project/use-get-projects", () => ({
  default: () => ({ data: [] }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canUpdateTasks: () => true,
    canAssignTasks: () => true,
  }),
}));
vi.mock("@/hooks/queries/column/use-get-columns", () => ({
  useGetColumns: () => ({ data: [] }),
}));
vi.mock("@/hooks/mutations/task/use-update-task-status", () => ({
  useUpdateTaskStatus: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/hooks/mutations/task-relation/use-create-task-relation", () => ({
  default: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/hooks/mutations/task-relation/use-delete-task-relation", () => ({
  default: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

beforeEach(() => {
  mocks.relations = [
    {
      id: "rel-1",
      relationType: "related",
      sourceTaskId: "task-1",
      targetTaskId: "task-2",
      targetTask: {
        id: "task-2",
        title: "Linked task",
        number: 2,
        status: "shipped",
        priority: null,
        userId: null,
        assigneeName: null,
        projectId: "project-1",
      },
    },
  ];
  mocks.projectData = {
    columns: [
      {
        id: "col-1",
        slug: "shipped",
        name: "Shipped",
        isFinal: true,
        icon: "Flame",
        tasks: [],
      },
      {
        id: "col-2",
        slug: "done",
        name: "Done",
        isFinal: true,
        icon: null,
        tasks: [
          {
            id: "task-3",
            title: "Done task",
            number: 3,
            status: "done",
          },
        ],
      },
    ],
  };
  useRelationPickerStore.setState({ request: null });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("TaskRelations", () => {
  it("resolves a linked task's final status and icon by column slug", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={client}>
        <TaskRelations
          taskId="task-1"
          projectId="project-1"
          workspaceId="workspace-1"
        />
      </QueryClientProvider>,
    );

    expect(
      screen.getByRole("button", { name: "Linked task" }).className,
    ).toContain("line-through");
    expect(container.querySelector("svg.lucide-flame")).not.toBeNull();
  });

  it("marks final-status candidates in the picker with the final icon", async () => {
    useRelationPickerStore.setState({
      request: { taskId: "task-1", mode: "related" },
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <TaskRelations
          taskId="task-1"
          projectId="project-1"
          workspaceId="workspace-1"
        />
      </QueryClientProvider>,
    );

    const item = await screen.findByText("Done task");
    expect(
      item.closest("button")?.querySelector("svg.lucide-circle-check-big") ??
        item.closest("button")?.querySelector("svg.lucide-check"),
    ).not.toBeNull();
  });
});
