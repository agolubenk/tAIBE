import { HTTPException } from "hono/http-exception";
import { brevnaRefusal } from "../../forest/permanence/brevna-rule";
import {
  assertStatusMayChange,
  type StatusChange,
} from "../../forest/permanence/permanent-status";

// Brevna guards (spec R-007, D-011): the closed column is a timber yard —
// a card enters it only from done, and never leaves it.
export function assertClosedColumnChange(from: string, to: string) {
  const refusal = brevnaRefusal(from, to);
  if (refusal === "closed-needs-done") {
    throw new HTTPException(409, {
      message: "Брёвна принимают только из Done",
    });
  }
  if (refusal === "closed-terminal") {
    throw new HTTPException(409, {
      message: "Карточка в Брёвнах — терминальный статус",
    });
  }
}

// Every status move answers both rules at once: the Brevna guards (in memory,
// so a refused move costs no query) and rule 1 of TB-45 (a permanent question
// keeps its status, assertStatusMayChange). A path that sets task.status calls
// this, never one of the two alone.
export async function assertTaskStatusTransition(
  executor: Parameters<typeof assertStatusMayChange>[0],
  changes: StatusChange[],
) {
  for (const change of changes)
    assertClosedColumnChange(change.from, change.to);
  await assertStatusMayChange(executor, changes);
}
