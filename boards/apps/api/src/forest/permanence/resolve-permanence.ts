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

// The category and its params as the write leaves them, checked by the rules
// of the TB-45 spec: the params fit the category (400, rule 3 among them),
// three changes are the owner's (rule 2), and a card in a final column takes
// no category (409 final_status). undefined — the write does not touch them.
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
  if (after.permanence !== null && (await inFinalColumn(input.taskId))) {
    throw new ForestError(
      "final_status",
      "a card in a final column takes no category: move it back to work first",
    );
  }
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

// Final as the felling reads it: the column with the card's status slug.
async function inFinalColumn(taskId: string) {
  const [row] = await db
    .select({ isFinal: columnTable.isFinal })
    .from(taskTable)
    .innerJoin(
      columnTable,
      and(
        eq(columnTable.projectId, taskTable.projectId),
        eq(columnTable.slug, taskTable.status),
      ),
    )
    .where(eq(taskTable.id, taskId))
    .limit(1);
  return row?.isFinal === true;
}
