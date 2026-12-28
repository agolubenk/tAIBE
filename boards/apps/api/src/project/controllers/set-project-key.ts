import { and, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type db from "../../database";
import { projectTable } from "../../database/schema";
import {
  findProjectKeyConflict,
  isSameProjectKey,
  projectKeyTakenMessage,
} from "../project-key";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// TB-327: the same key rule as updateProject, inside the approval transaction.
export async function setProjectKeyInTx(
  tx: Transaction,
  workspaceId: string,
  projectId: string,
  newKey: string,
) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(1524, hashtext(${workspaceId}))`,
  );
  const [existing] = await tx
    .select()
    .from(projectTable)
    .where(
      and(
        eq(projectTable.id, projectId),
        eq(projectTable.workspaceId, workspaceId),
      ),
    )
    .for("update");
  if (!existing) {
    throw new HTTPException(404, {
      message:
        "Project doesn't exist or doesn't belong to the specified workspace",
    });
  }
  if (existing.slug === newKey) return { before: existing, after: existing };
  if (!isSameProjectKey(newKey, existing.slug)) {
    const keyConflict = await findProjectKeyConflict(tx, workspaceId, newKey, {
      excludeProjectId: projectId,
    });
    if (keyConflict) {
      throw new HTTPException(409, {
        message: projectKeyTakenMessage(newKey, keyConflict.name),
      });
    }
  }
  const [after] = await tx
    .update(projectTable)
    .set({ slug: newKey })
    .where(eq(projectTable.id, projectId))
    .returning();
  if (!after) throw new Error("project key update returned no row");
  return { before: existing, after };
}
