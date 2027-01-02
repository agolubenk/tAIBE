import { and, eq, inArray, isNotNull } from "drizzle-orm";
import db from "../../database";
import { cardMetaTable } from "../../database/forest-schema";
import { projectTable, taskTable } from "../../database/schema";
import type { ForestActor } from "../actor";
import { ForestError } from "../forest-error";
import { writeJournal } from "../journal";
import { type BrevnaRefusal, brevnaRefusal } from "./brevna-rule";

type Executor = Pick<typeof db, "select" | "insert">;

export type StatusChange = { taskId: string; from: string; to: string };

// The server's own writes (sync refusals now, the scheduler in S45-3, Д1).
export const PERMANENCE_ACTOR: ForestActor = {
  kind: "system",
  id: "system:permanence",
  name: "permanence",
  userId: "system:permanence",
};

export const STATUS_REFUSED = "permanence.status_refused";

// The cards among these that hold a category. The caller holds the task rows
// (FOR UPDATE or KEY SHARE), and a category is set under a share lock of the
// same row (resolve-permanence), so the answer stands until the commit.
export async function permanentAmong(executor: Executor, taskIds: string[]) {
  if (taskIds.length === 0) return new Set<string>();
  const rows = await executor
    .select({ taskId: cardMetaTable.taskId })
    .from(cardMetaTable)
    .where(
      and(
        inArray(cardMetaTable.taskId, taskIds),
        isNotNull(cardMetaTable.permanence),
      ),
    );
  return new Set(rows.map((row) => row.taskId));
}

// Rule 1 of the TB-45 spec for a request of a person or an agent: a card with
// a category does not change status. The same status (a reorder) passes.
export async function assertStatusMayChange(
  executor: Executor,
  changes: StatusChange[],
) {
  const moving = changes.filter((change) => change.from !== change.to);
  const held = await permanentAmong(
    executor,
    moving.map((change) => change.taskId),
  );
  if (held.size === 0) return;
  throw new ForestError(
    "permanent",
    "a permanent question does not change status: remove its category first — only with the owner's «да»",
  );
}

export type SyncRefusal = BrevnaRefusal | "permanent-question";

export type StatusSyncResult = {
  status: string;
  refused: SyncRefusal | null;
};

// A sync refusal keeps the card's status; the journal is the only trace a
// person sees, so the reason goes there too.
async function logSyncRefusal(
  executor: Executor,
  input: {
    taskId: string;
    from: string;
    to: string;
    source: string;
    reason: SyncRefusal;
  },
) {
  const [place] = await executor
    .select({ workspaceId: projectTable.workspaceId })
    .from(taskTable)
    .innerJoin(projectTable, eq(projectTable.id, taskTable.projectId))
    .where(eq(taskTable.id, input.taskId))
    .limit(1);
  await writeJournal(
    {
      workspaceId: place?.workspaceId ?? null,
      actor: PERMANENCE_ACTOR,
      action: STATUS_REFUSED,
      targetType: "task",
      targetId: input.taskId,
      outcome: "denied",
      detail: `${input.source}: ${input.from} -> ${input.to} (${input.reason})`,
    },
    executor,
  );
}

// Rule 1 of TB-45 and R-8 for an incoming sync: nobody reads a 409 there, so
// the status stays, the rest of the edit applies, and the journal keeps the
// refusal with its reason. The decision is taken on the card's own status in
// the database — a declared `from` may already be stale.
export async function statusFromSync(
  executor: Executor,
  input: { taskId: string; to: string; source: string; from?: string },
): Promise<StatusSyncResult> {
  const [task] = await executor
    .select({ status: taskTable.status })
    .from(taskTable)
    .where(eq(taskTable.id, input.taskId));
  const current = task?.status ?? input.from ?? input.to;
  if (current === input.to) return { status: current, refused: null };

  const brevna = brevnaRefusal(current, input.to);
  if (brevna) {
    await logSyncRefusal(executor, {
      taskId: input.taskId,
      from: current,
      to: input.to,
      source: input.source,
      reason: brevna,
    });
    return { status: current, refused: brevna };
  }

  const held = await permanentAmong(executor, [input.taskId]);
  if (!held.has(input.taskId)) return { status: input.to, refused: null };

  await logSyncRefusal(executor, {
    taskId: input.taskId,
    from: current,
    to: input.to,
    source: input.source,
    reason: "permanent-question",
  });
  return { status: current, refused: "permanent-question" };
}

// statusFromSync for a sync that knows only the status it wants. undefined —
// keep the status.
export async function syncedStatus(
  executor: Executor,
  input: { taskId: string; to: string; source: string },
) {
  const [task] = await executor
    .select({ status: taskTable.status })
    .from(taskTable)
    .where(eq(taskTable.id, input.taskId));
  if (!task) return undefined;
  const result = await statusFromSync(executor, input);
  return result.status === input.to ? result.status : undefined;
}
