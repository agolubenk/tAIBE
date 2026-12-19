import { and, eq } from "drizzle-orm";
import { columnTable, taskTable } from "../../database/schema";
import { claimTaskNumber } from "../../task/controllers/claim-task-numbers";
import { nextTaskPosition } from "../../task/controllers/next-task-position";
import type { Tx } from "../tx";

const START_STATUS = "to-do";

// A card the server makes in a project (TB-45: the scheduler's episode, the
// guard's bug; TB-170: a finding): in «to-do», with its number and position.
// The caller publishes events after commit.
export async function insertCard(
  tx: Tx,
  input: {
    projectId: string;
    title: string;
    description: string;
    priority?: string;
    dueDate?: Date | null;
  },
) {
  const [column] = await tx
    .select({ id: columnTable.id })
    .from(columnTable)
    .where(
      and(
        eq(columnTable.projectId, input.projectId),
        eq(columnTable.slug, START_STATUS),
      ),
    )
    .limit(1);
  const number = await claimTaskNumber(input.projectId, tx);
  const position = await nextTaskPosition(
    tx,
    input.projectId,
    START_STATUS,
    column?.id ?? null,
  );
  const [task] = await tx
    .insert(taskTable)
    .values({
      projectId: input.projectId,
      title: input.title,
      description: input.description,
      status: START_STATUS,
      columnId: column?.id ?? null,
      priority: input.priority ?? "no-priority",
      dueDate: input.dueDate ?? null,
      number,
      position,
    })
    .returning();
  if (!task) throw new Error("card insert returned nothing");
  return task;
}
