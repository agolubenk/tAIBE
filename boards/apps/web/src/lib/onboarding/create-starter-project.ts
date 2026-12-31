import createProject from "@/fetchers/project/create-project";
import importTasks, { type TaskToImport } from "@/fetchers/task/import-tasks";
import generateProjectSlug from "@/lib/generate-project-id";

export const FALLBACK_PROJECT_SLUG = "PRJ";

export type StarterProject = {
  projectId: string;
  projectName: string;
  taskCount: number;
};

export async function createStarterProject({
  workspaceId,
  name,
  tasks,
}: {
  workspaceId: string;
  name: string;
  tasks: TaskToImport[];
}): Promise<StarterProject> {
  const project = await createProject({
    name,
    slug: generateProjectSlug(name) || FALLBACK_PROJECT_SLUG,
    workspaceId,
    icon: "Layout",
  });
  const imported = await importTasks(project.id, tasks).catch(() => null);
  return {
    projectId: project.id,
    projectName: project.name,
    taskCount: imported?.results.successful ?? 0,
  };
}
