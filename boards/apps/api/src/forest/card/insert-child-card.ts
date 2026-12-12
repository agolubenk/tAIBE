import { taskRelationTable } from "../../database/schema";
import type { Tx } from "../tx";
import { insertCard } from "./insert-card";

// A subcard the server makes under a card (TB-45: the scheduler's episode,
// the guard's bug): a card of the parent's project, linked as a subtask. The
// caller publishes events after commit.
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
  const { parent, ...card } = input;
  const task = await insertCard(tx, { ...card, projectId: parent.projectId });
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
