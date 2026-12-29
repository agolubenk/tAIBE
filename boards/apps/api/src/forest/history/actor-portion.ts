import type { CardPlan } from "./plan-edits";

// R-023 rule 5: one rollback call reverts up to 200 edits, whole cards only.
export const PORTION_MAX = 200;

// TB-43 leaf (label `local`): the bodies are the leaf's work; the contract is
// these comments.
//
// The number of edits of the plan with verdict "revert".
export function revertCount(plan: CardPlan): number {
  return plan.edits.filter((edit) => edit.verdict === "revert").length;
}

// The cards one call rolls back. Rules:
// - Only plans with revertCount > 0, in the input order.
// - Whole cards: add the next plan while the sum of revertCount stays
//   <= max. Stop at the first plan that does not fit; do not skip it.
// - The first plan with revertCount > 0 is always in, even above max, so a
//   call always makes progress.
// - No plan with revertCount > 0: an empty list.
export function takePortion(
  plans: readonly CardPlan[],
  max: number = PORTION_MAX,
): CardPlan[] {
  const portion: CardPlan[] = [];
  let sum = 0;
  for (const plan of plans) {
    const count = revertCount(plan);
    if (count === 0) continue;
    if (portion.length > 0 && sum + count > max) break;
    portion.push(plan);
    sum += count;
  }
  return portion;
}
