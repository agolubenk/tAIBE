import { and, asc, eq, isNull } from "drizzle-orm";
import db from "../../database";
import { columnTable, projectTable } from "../../database/schema";
import { projectAccessCondition } from "../../project-access/project-access-condition";

export type WorkspaceProjectColumns = {
  id: string;
  slug: string;
  name: string;
  columns: { slug: string; name: string; isFinal: boolean }[];
};

// IDEA-38: one read for the Nerve — every project's columns in a workspace,
// so a column that starts or stops closing cards reaches all roles.
async function getWorkspaceColumns(workspaceId: string, userId: string) {
  const rows = await db
    .select({
      projectId: projectTable.id,
      projectSlug: projectTable.slug,
      projectName: projectTable.name,
      slug: columnTable.slug,
      name: columnTable.name,
      isFinal: columnTable.isFinal,
    })
    .from(projectTable)
    .leftJoin(columnTable, eq(columnTable.projectId, projectTable.id))
    .where(
      and(
        eq(projectTable.workspaceId, workspaceId),
        isNull(projectTable.archivedAt),
        projectAccessCondition(userId, projectTable.id),
      ),
    )
    .orderBy(
      asc(projectTable.slug),
      asc(projectTable.id),
      asc(columnTable.position),
    );

  const projects = new Map<string, WorkspaceProjectColumns>();
  for (const row of rows) {
    let project = projects.get(row.projectId);
    if (!project) {
      project = {
        id: row.projectId,
        slug: row.projectSlug,
        name: row.projectName,
        columns: [],
      };
      projects.set(row.projectId, project);
    }
    if (row.slug !== null) {
      project.columns.push({
        slug: row.slug,
        name: row.name ?? row.slug,
        isFinal: row.isFinal ?? false,
      });
    }
  }
  return { projects: [...projects.values()] };
}

export default getWorkspaceColumns;
