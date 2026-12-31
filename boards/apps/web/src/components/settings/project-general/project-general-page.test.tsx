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
import type { ProjectWithTasks } from "@/types/project";
import { ProjectGeneralPage } from "./project-general-page";
import useProjectStore from "@/store/project";

const m = vi.hoisted(() => ({
  update: vi.fn(),
  error: vi.fn(),
  projectId: "p1",
  fetchedProject: undefined as ProjectWithTasks | undefined,
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ projectId: m.projectId }),
  useNavigate: () => vi.fn(),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "w1", name: "Studio" } }),
}));
vi.mock("@/hooks/queries/task/use-get-tasks", () => ({
  useGetTasks: () => ({ data: m.fetchedProject }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canManageProjects: () => true,
    canDeleteProjects: () => false,
  }),
}));
vi.mock("@/hooks/mutations/project/use-update-project", () => ({
  default: () => ({ mutateAsync: m.update }),
}));
vi.mock(
  "@/components/settings/project-general/project-details-section",
  async () => {
    const { useWatch } = await import("react-hook-form");
    return {
      ProjectDetailsSection: ({ form }: { form: any }) => {
        const name = useWatch({ control: form.control, name: "name" });
        return (
          <input
            aria-label="project-name"
            value={name ?? ""}
            onChange={(event) =>
              form.setValue("name", event.target.value, {
                shouldDirty: true,
                shouldValidate: true,
              })
            }
          />
        );
      },
    };
  },
);
vi.mock("@/components/settings/project-general/project-tasks-section", () => ({
  ProjectTasksSection: () => null,
}));
vi.mock("@/components/settings/project-general/project-danger-zone", () => ({
  ProjectDangerZone: () => null,
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: m.error },
}));

const projectA = {
  id: "p1",
  name: "Project A",
  slug: "A",
  description: "",
  icon: "Layout",
} as ProjectWithTasks;
const projectB = {
  id: "p2",
  name: "Project B",
  slug: "B",
  description: "",
  icon: "Layout",
} as ProjectWithTasks;

describe("ProjectGeneralPage", () => {
  afterEach(cleanup);

  beforeEach(() => {
    vi.clearAllMocks();
    m.update.mockResolvedValue(undefined);
    m.projectId = "p1";
    m.fetchedProject = undefined;
    useProjectStore.setState({ project: undefined });
  });

  it("hides the form while the store still holds another project", () => {
    useProjectStore.setState({ project: projectA });
    m.projectId = "p2";

    render(<ProjectGeneralPage />);

    expect(screen.queryByLabelText("project-name")).toBeNull();
  });

  it("shows the opened project once its data arrives and forgets the previous one", async () => {
    useProjectStore.setState({ project: projectA });
    const { rerender } = render(<ProjectGeneralPage />);
    expect(
      (screen.getByLabelText("project-name") as HTMLInputElement).value,
    ).toBe("Project A");

    fireEvent.change(screen.getByLabelText("project-name"), {
      target: { value: "Edited A" },
    });

    m.projectId = "p2";
    m.fetchedProject = undefined;
    rerender(<ProjectGeneralPage />);
    expect(screen.queryByLabelText("project-name")).toBeNull();
    await waitFor(() =>
      expect(m.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ id: "p2" }),
      ),
    );

    m.fetchedProject = projectB;
    rerender(<ProjectGeneralPage />);

    await waitFor(() =>
      expect(
        (screen.getByLabelText("project-name") as HTMLInputElement).value,
      ).toBe("Project B"),
    );
  });
});
