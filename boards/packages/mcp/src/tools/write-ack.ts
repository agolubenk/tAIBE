import { z } from "zod";

// A write tool answers with what the next call needs, not the whole object:
// the saved description or comment would stay in the model's window and be
// read again on every later turn (SE-164). The whole object is one flag or one
// read tool away.

export type AckKind = "task" | "comment";

const ACK_FIELDS: Record<AckKind, readonly string[]> = {
  task: ["id", "number", "title", "status", "priority", "userId"],
  comment: ["id", "taskId", "type", "createdAt"],
};

/** Write tools that answer with a short ack and what to keep from the API object. */
export const ACK_KINDS: Record<string, AckKind> = {
  create_task: "task",
  update_task: "task",
  move_task: "task",
  update_task_status: "task",
  update_task_assignee: "task",
  update_task_due_date: "task",
  create_task_comment: "comment",
  update_task_comment: "comment",
};

export const echoSchema = z
  .enum(["ack", "full"])
  .optional()
  .describe(
    'The whole written object with "full"; by default the short ack (id, status and the small changed fields).',
  );

export function writeAck(kind: AckKind, data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const source = data as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const field of ACK_FIELDS[kind]) {
    if (source[field] !== undefined) out[field] = source[field];
  }
  return out;
}
