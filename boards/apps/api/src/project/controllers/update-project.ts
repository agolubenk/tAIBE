import { and, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { projectTable } from "../../database/schema";
import {
  findProjectKeyConflict,
  isSameProjectKey,
  projectKeyTakenMessage,
} from "../project-key";

type ProjectChanges = {
  name?: string;
  icon?: string;
  slug?: string;
  description?: string;
  isPublic?: boolean;
};

// Clients show an empty description and the default icon for null.
function changesDetails(
  project: typeof projectTable.$inferSelect,
  { name, icon, slug, description }: ProjectChanges,
) {
  return (
    (name !== undefined && name !== project.name) ||
    (slug !== undefined && slug !== project.slug) ||
    (icon !== undefined && icon !== (project.icon ?? "Layout")) ||
    (description !== undefined && description !== (project.description ?? ""))
  );
}

async function updateProject(
  id: string,
  changes: ProjectChanges,
  workspaceId: string,
  canShare: boolean,
) {
  const { slug, isPublic } = changes;

  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(1524, hashtext(${workspaceId}))`,
    );

    const [existingProject] = await tx
      .select()
      .from(projectTable)
      .where(
        and(eq(projectTable.id, id), eq(projectTable.workspaceId, workspaceId)),
      )
      .for("update");

    if (!existingProject) {
      throw new HTTPException(404, {
        message:
          "Project doesn't exist or doesn't belong to the specified workspace",
      });
    }

    const changesVisibility =
      isPublic !== undefined && isPublic !== Boolean(existingProject.isPublic);

    if (changesVisibility && !canShare) {
      throw new HTTPException(403, {
        message:
          "Changing project visibility requires the project:share permission",
      });
    }

    // A tab opened before TB-368 sends the visibility it loaded with every
    // settings save, so it could publish a project closed in the meantime.
    if (
      changesVisibility &&
      isPublic &&
      changesDetails(existingProject, changes)
    ) {
      throw new HTTPException(409, {
        message:
          "Nothing was saved: this project is private now. Reload the page and try again. To make the project public, change only its visibility.",
      });
    }

    if (Object.values(changes).every((value) => value === undefined)) {
      return existingProject;
    }

    if (slug !== undefined && !isSameProjectKey(slug, existingProject.slug)) {
      const keyConflict = await findProjectKeyConflict(tx, workspaceId, slug, {
        excludeProjectId: id,
      });
      if (keyConflict) {
        throw new HTTPException(409, {
          message: projectKeyTakenMessage(slug, keyConflict.name),
        });
      }
    }

    const [updatedProject] = await tx
      .update(projectTable)
      .set(changes)
      .where(eq(projectTable.id, id))
      .returning();

    return updatedProject;
  });
}

export default updateProject;
