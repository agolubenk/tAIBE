import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const m = vi.hoisted(() => ({
  createProject: vi.fn(),
  importTasks: vi.fn(),
}));

vi.mock("@/fetchers/project/create-project", () => ({
  default: (input: unknown) => m.createProject(input),
}));
vi.mock("@/fetchers/task/import-tasks", () => ({
  default: (projectId: string, tasks: unknown[]) =>
    m.importTasks(projectId, tasks),
}));

import {
  createStarterProject,
  FALLBACK_PROJECT_SLUG,
} from "./create-starter-project";

const tasks = [{ title: "First", status: "to-do" }];

beforeEach(() => {
  m.createProject.mockReset();
  m.importTasks.mockReset();
  m.createProject.mockResolvedValue({ id: "project-1", name: "Alpha Beta" });
  m.importTasks.mockResolvedValue({
    results: { total: 1, successful: 1, failed: 0 },
  });
});

describe("createStarterProject", () => {
  it("creates the project with a generated slug and imports the starter tasks", async () => {
    const project = await createStarterProject({
      workspaceId: "workspace-1",
      name: "Alpha Beta",
      tasks,
    });

    expect(project).toEqual({
      projectId: "project-1",
      projectName: "Alpha Beta",
      taskCount: 1,
    });
    expect(m.createProject).toHaveBeenCalledWith({
      name: "Alpha Beta",
      slug: "AB",
      workspaceId: "workspace-1",
      icon: "Layout",
    });
    expect(m.importTasks).toHaveBeenCalledWith("project-1", tasks);
  });

  it("falls back to PRJ when the name has no letters or numbers", async () => {
    await createStarterProject({
      workspaceId: "workspace-1",
      name: "!!!",
      tasks,
    });

    expect(m.createProject).toHaveBeenCalledWith(
      expect.objectContaining({ slug: FALLBACK_PROJECT_SLUG }),
    );
  });

  it("still returns the created project when importing starter tasks fails", async () => {
    m.importTasks.mockRejectedValue(new Error("import failed"));

    await expect(
      createStarterProject({
        workspaceId: "workspace-1",
        name: "Alpha Beta",
        tasks,
      }),
    ).resolves.toEqual({
      projectId: "project-1",
      projectName: "Alpha Beta",
      taskCount: 0,
    });
  });

  it("reports the successful count when only some starter tasks were imported", async () => {
    m.importTasks.mockResolvedValue({
      results: { total: 3, successful: 2, failed: 1 },
    });

    await expect(
      createStarterProject({
        workspaceId: "workspace-1",
        name: "Alpha Beta",
        tasks,
      }),
    ).resolves.toEqual({
      projectId: "project-1",
      projectName: "Alpha Beta",
      taskCount: 2,
    });
  });
});
