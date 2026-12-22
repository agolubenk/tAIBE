import { and, eq } from "drizzle-orm";
import {
  columnTable,
  taskRelationTable,
  taskTable,
} from "../../database/schema";
import { claimTaskNumber } from "../../task/controllers/claim-task-numbers";
import { nextTaskPosition } from "../../task/controllers/next-task-position";
import type { Tx } from "../tx";

const START_STATUS = "to-do";

// A subcard the server makes under a card (TB-45: the scheduler's episode,
// the guard's bug): in «to-do» of the parent's project, with its number and
// position, linked as a subtask. The caller publishes events after commit.
export async function insertChildCard(
  tx: Tx,
  input: {
    parent: { id: string; projectId: string };
    title: string;
    description: string;
    priority?: string;
    dueDate?: Date | null;
  },
) {
  const { parent } = input;
  const [column] = await tx
    .select({ id: columnTable.id })
    .from(columnTable)
    .where(
      and(
        eq(columnTable.projectId, parent.projectId),
        eq(columnTable.slug, START_STATUS),
      ),
    )
    .limit(1);
  const number = await claimTaskNumber(parent.projectId, tx);
  const position = await nextTaskPosition(
    tx,
    parent.projectId,
    START_STATUS,
    column?.id ?? null,
  );
  const [task] = await tx
    .insert(taskTable)
    .values({
      projectId: parent.projectId,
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
  if (!task) throw new Error("child card insert returned nothing");
  const [relation] = await tx
    .insert(taskRelationTable)
    .values({
      sourceTaskId: parent.id,
      targetTaskId: task.id,
      relationType: "subtask",
    })
    .returning();
  if (!relation) throw new Error("child card relation insert returned nothing");
  return { task, relation };
}
