import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { activityTable, taskTable } from "../../database/schema";
import { publishEvent } from "../../events";
import { trackHandler } from "../../events/in-flight";
import { type AuthorKind, markEdit } from "../../forest/author-kind";
import { deleteOrphanedAssets } from "../../storage/cleanup-assets";

async function updateComment(
  userId: string,
  id: string,
  content: string,
  // TB-83 / SE-84: who edits it; an agent's edit marks the comment agent.
  editor?: AuthorKind,
) {
  const [existing] = await db
    .select({
      id: activityTable.id,
      userId: activityTable.userId,
      content: activityTable.content,
      taskId: activityTable.taskId,
      eventData: activityTable.eventData,
    })
    .from(activityTable)
    .where(and(eq(activityTable.id, id), eq(activityTable.type, "comment")))
    .limit(1);

  if (!existing) {
    throw new HTTPException(404, {
      message: "Comment not found",
    });
  }

  if (existing.userId !== userId) {
    throw new HTTPException(403, {
      message: "Not the author of this comment",
    });
  }

  const [updated] = await db
    .update(activityTable)
    .set({ content, eventData: markEdit(existing.eventData, editor) })
    .where(
      and(
        eq(activityTable.id, id),
        eq(activityTable.userId, userId),
        eq(activityTable.type, "comment"),
      ),
    )
    .returning();

  if (!updated) {
    throw new HTTPException(404, {
      message: "Comment not found",
    });
  }

  const [task] = await db
    .select({ projectId: taskTable.projectId })
    .from(taskTable)
    .where(eq(taskTable.id, updated.taskId))
    .limit(1);

  if (task) {
    await publishEvent("comment.updated", {
      ...updated,
      projectId: task.projectId,
      userId,
    });
  }

  void trackHandler(
    deleteOrphanedAssets(existing.content, content, {
      taskId: existing.taskId,
    }).catch(() => {}),
  );

  return updated;
}

export default updateComment;
