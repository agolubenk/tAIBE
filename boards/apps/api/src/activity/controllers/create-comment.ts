import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import {
  activityTable,
  projectTable,
  taskTable,
  userTable,
} from "../../database/schema";
import { publishEvent } from "../../events";
import { type AuthorKind, authorMark } from "../../forest/author-kind";
import createNotification from "../../notification/controllers/create-notification";
import { parseMentionIds } from "../../utils/parse-mentions";
import type { DialogMark } from "../../forest/dialog/session-dialog";

const IDEMPOTENCY_KEY_MAX = 200;

type IdempotencyMeta = { key: string; hash: string };

function idempotencyMeta(
  key: string | undefined,
  content: string,
): IdempotencyMeta | undefined {
  if (!key) return undefined;
  return {
    key,
    hash: createHash("sha256").update(content).digest("hex"),
  };
}

function readIdempotency(eventData: unknown): IdempotencyMeta | undefined {
  if (!eventData || typeof eventData !== "object") return undefined;
  const meta = (eventData as { idempotency?: unknown }).idempotency;
  if (!meta || typeof meta !== "object") return undefined;
  const { key, hash } = meta as { key?: unknown; hash?: unknown };
  return typeof key === "string" && typeof hash === "string"
    ? { key, hash }
    : undefined;
}

async function insertComment(
  values: typeof activityTable.$inferInsert,
  taskId: string,
  userId: string,
  idempotency: IdempotencyMeta | undefined,
) {
  if (!idempotency) {
    const [activity] = await db
      .insert(activityTable)
      .values(values)
      .returning();
    return { activity, replay: false };
  }

  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`comment-idempotency:${userId}:${idempotency.key}`}, 0))`,
    );
    const [existing] = await tx
      .select()
      .from(activityTable)
      .where(
        and(
          eq(activityTable.userId, userId),
          eq(activityTable.type, "comment"),
          sql`${activityTable.eventData}->'idempotency'->>'key' = ${idempotency.key}`,
        ),
      )
      .limit(1);
    if (existing) {
      const stored = readIdempotency(existing.eventData);
      if (existing.taskId !== taskId || stored?.hash !== idempotency.hash) {
        throw new HTTPException(409, {
          message: "Idempotency-Key was already used with a different comment",
        });
      }
      return { activity: existing, replay: true };
    }
    const [created] = await tx.insert(activityTable).values(values).returning();
    return { activity: created, replay: false };
  });
}

async function createComment(
  taskId: string,
  userId: string,
  content: string,
  external?: { userName: string; source: string },
  // TB-83: who wrote it, recorded with the comment.
  author?: AuthorKind,
  // R-026: the comment of a linked session joins its group's dialog.
  dialog?: DialogMark | null,
  // Idempotency-Key: the same key returns the first comment instead of a copy.
  idempotencyKey?: string,
) {
  const key = idempotencyKey?.trim() || undefined;
  if (key && key.length > IDEMPOTENCY_KEY_MAX) {
    throw new HTTPException(400, {
      message: `Idempotency-Key must be at most ${IDEMPOTENCY_KEY_MAX} characters`,
    });
  }
  const idempotency = idempotencyMeta(key, content);
  const eventData = {
    ...authorMark(author),
    ...(dialog ? { dialog } : {}),
    ...(idempotency ? { idempotency } : {}),
  };

  const { activity, replay } = await insertComment(
    {
      taskId,
      type: "comment",
      userId,
      content,
      eventData: Object.keys(eventData).length ? eventData : null,
      ...(external
        ? {
            externalUserName: external.userName,
            externalSource: external.source,
          }
        : {}),
    },
    taskId,
    userId,
    idempotency,
  );

  if (!activity) {
    throw new HTTPException(500, {
      message: "Failed to create activity",
    });
  }

  if (replay) return activity;

  const [user] = await db
    .select({ name: userTable.name })
    .from(userTable)
    .where(eq(userTable.id, userId));

  const [task] = await db
    .select({
      assigneeId: taskTable.userId,
      projectId: taskTable.projectId,
      title: taskTable.title,
      workspaceId: projectTable.workspaceId,
    })
    .from(taskTable)
    .innerJoin(projectTable, eq(taskTable.projectId, projectTable.id))
    .where(eq(taskTable.id, taskId));

  if (task) {
    await publishEvent("comment.created", {
      ...activity,
      comment: `**${user?.name}** commented:\n> ${content}`,
      projectId: task.projectId,
    });
  }

  // Notify any workspace members @mentioned in the comment (not the author).
  const mentionedIds = parseMentionIds(content).filter((id) => id !== userId);
  for (const mentionedId of mentionedIds) {
    await createNotification({
      userId: mentionedId,
      type: "task_mention",
      eventData: {
        taskTitle: task?.title ?? null,
        mentionerName: user?.name ?? null,
        projectId: task?.projectId ?? null,
        workspaceId: task?.workspaceId ?? null,
      },
      resourceId: taskId,
      resourceType: "task",
    });
  }

  if (
    task?.assigneeId &&
    task.assigneeId !== userId &&
    !mentionedIds.includes(task.assigneeId)
  ) {
    await createNotification({
      userId: task.assigneeId,
      type: "task_comment",
      eventData: {
        taskTitle: task.title,
        commenterName: user?.name ?? null,
        commentPreview: content.slice(0, 160),
        projectId: task.projectId,
        workspaceId: task.workspaceId,
      },
      resourceId: taskId,
      resourceType: "task",
    });
  }

  return activity;
}

export default createComment;
