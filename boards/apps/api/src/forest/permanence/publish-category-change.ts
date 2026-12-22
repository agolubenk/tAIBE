import { eq } from "drizzle-orm";
import db from "../../database";
import { taskTable } from "../../database/schema";
import { publishEvent } from "../../events";

// Rule 4 (TB-45): a category write takes a card off the project board or puts
// it back. Open boards hear task.updated, read the card again and see its
// permanence (#597, boards N1). The write is done: a failed publish is logged.
export async function publishCategoryChange(taskId: string, userId: string) {
  const [task] = await db
    .select({
      id: taskTable.id,
      projectId: taskTable.projectId,
      title: taskTable.title,
      status: taskTable.status,
    })
    .from(taskTable)
    .where(eq(taskTable.id, taskId))
    .limit(1);
  if (!task) return;
  await publishEvent("task.updated", {
    taskId: task.id,
    projectId: task.projectId,
    title: task.title,
    status: task.status,
    userId,
  }).catch((error: unknown) => {
    console.error("Failed to publish a category change:", error);
  });
}
