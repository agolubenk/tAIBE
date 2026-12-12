import { and, eq } from "drizzle-orm";
import db from "../../database";
import { columnTable, taskTable } from "../../database/schema";
import type { ForestActorKind } from "../actor";
import type { CardMetaRow } from "../card/card-meta";
import type { CardMetaPatch } from "../card/card-patch";
import { ForestError } from "../forest-error";
import {
  decidePermanenceWrite,
  type PermanenceState,
  resetsDueDate,
} from "./decide-permanence-write";
import { parsePermanenceParams } from "./permanence-params";

export type PermanenceValues = Pick<
  CardMetaRow,
  "permanence" | "permanenceParams"
> & { nextDueAt?: null };

type Executor = Pick<typeof db, "select">;

// The category and its params as the write leaves them, checked by the rules
// of the TB-45 spec: the params fit the category (400, rule 3 among them) and
// three changes are the owner's (rule 2). A category also needs a card out of
// the final columns: assertCategoryFits, in the transaction of the write.
// undefined — the write does not touch them.
export async function resolvePermanence(input: {
  taskId: string;
  stored: CardMetaRow | undefined;
  patch: CardMetaPatch;
  actorKind: ForestActorKind;
}): Promise<PermanenceValues | undefined> {
  const { patch, stored } = input;
  if (patch.permanence === undefined && patch.permanenceParams === undefined) {
    return undefined;
  }
  const before: PermanenceState = {
    permanence: stored?.permanence ?? null,
    params: stored?.permanenceParams ?? null,
  };
  const after = nextState(before, patch);
  const decision = decidePermanenceWrite(before, after, input.actorKind);
  if (!decision.ok) throw new ForestError(decision.code, decision.message);
  return {
    permanence: after.permanence,
    permanenceParams: after.params,
    ...(resetsDueDate(before, after) ? { nextDueAt: null } : {}),
  };
}

function nextState(
  before: PermanenceState,
  patch: CardMetaPatch,
): PermanenceState {
  const permanence =
    patch.permanence === undefined ? before.permanence : patch.permanence;
  if (permanence === null) {
    if (patch.permanenceParams != null) {
      throw new ForestError(
        "permanence_invalid",
        "permanenceParams need a category: send permanence too",
      );
    }
    return { permanence: null, params: null };
  }
  if (
    permanence !== before.permanence &&
    patch.permanenceParams === undefined
  ) {
    throw new ForestError(
      "permanence_invalid",
      `a new category needs its permanenceParams (${permanence})`,
    );
  }
  const raw =
    patch.permanenceParams === undefined
      ? before.params
      : patch.permanenceParams;
  const parsed = parsePermanenceParams(permanence, raw ?? undefined);
  if (!parsed.ok) throw new ForestError("permanence_invalid", parsed.message);
  return { permanence, params: parsed.params };
}

// 409 final_status for a card in a final column (final as the felling reads
// it: the column with the card's status slug). The share lock of the task row
// holds a status change back until the category is written; a status change
// holds the row for update and reads the category (rule 1, permanent-status).
export async function assertCategoryFits(executor: Executor, taskId: string) {
  const [task] = await executor
    .select({ projectId: taskTable.projectId, status: taskTable.status })
    .from(taskTable)
    .where(eq(taskTable.id, taskId))
    .for("share");
  if (!task) return;
  const [column] = await executor
    .select({ isFinal: columnTable.isFinal })
    .from(columnTable)
    .where(
      and(
        eq(columnTable.projectId, task.projectId),
        eq(columnTable.slug, task.status),
      ),
    )
    .limit(1);
  if (column?.isFinal) {
    throw new ForestError(
      "final_status",
      "a card in a final column takes no category: move it back to work first",
    );
  }
}
