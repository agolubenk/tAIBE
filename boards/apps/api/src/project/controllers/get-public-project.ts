import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { projectTable } from "../../database/schema";
import getTasks, {
  type GetTasksOptions,
} from "../../task/controllers/get-tasks";

export async function getPublicProject(
  id: string,
  options: GetTasksOptions = {},
) {
  const [project] = await db
    .select({ isPublic: projectTable.isPublic })
    .from(projectTable)
    .where(eq(projectTable.id, id))
    .limit(1);

  if (!project) {
    throw new HTTPException(404, {
      message: "Project not found",
    });
  }

  if (!project.isPublic) {
    throw new HTTPException(403, {
      message: "Project is not public",
    });
  }

  // Rule 4 (TB-45): a public board is a project board, so it lists only
  // cards without a permanent-question category, whatever the query asks.
  const result = await getTasks(id, {
    ...options,
    publicOnly: true,
    permanence: "none",
  });

  if (!result.data) {
    throw new HTTPException(404, {
      message: "Project not found",
    });
  }

  if (!result.data.isPublic) {
    throw new HTTPException(403, {
      message: "Project is not public",
    });
  }

  return { ...result.data, pagination: result.pagination };
}
