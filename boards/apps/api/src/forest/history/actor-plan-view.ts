import type { CardPlan, EditKind, Verdict } from "./plan-edits";

// R-023 rule 5 and 10: the plan answer lists up to 500 edits, field names
// without values.
export const PLAN_EDITS_MAX = 500;

export type PlanEditView = {
  taskId: string;
  historyId: string;
  kind: EditKind;
  fields: string[];
  verdict: Verdict;
  reason: string | null;
  createdAt: string;
};

export type PlanView = {
  edits: PlanEditView[];
  counts: Record<Verdict, number>;
  // Plans with at least one edit.
  cards: number;
  truncated: boolean;
};

// TB-43 leaf (label `local`): the body is the leaf's work; the contract is
// this comment and the types above.
//
// - edits: all edits of all plans, plan order then edit order, the first
//   `max` of them. createdAt as toISOString(). Other fields as in
//   PlannedEdit; autofillId is not shown.
// - counts: every edit of every plan by verdict, also the ones after `max`;
//   each of the four keys is present (0 if none).
// - cards: plans with edits.length > 0.
// - truncated: the total number of edits > max.
export function planView(
  plans: readonly CardPlan[],
  max: number = PLAN_EDITS_MAX,
): PlanView {
  const counts: Record<Verdict, number> = {
    revert: 0,
    already: 0,
    conflict: 0,
    fixed: 0,
  };
  const edits: PlanEditView[] = [];
  let total = 0;
  for (const plan of plans) {
    for (const edit of plan.edits) {
      counts[edit.verdict] += 1;
      total += 1;
      if (edits.length < max) {
        edits.push({
          taskId: plan.taskId,
          historyId: edit.historyId,
          kind: edit.kind,
          fields: edit.fields,
          verdict: edit.verdict,
          reason: edit.reason,
          createdAt: edit.createdAt.toISOString(),
        });
      }
    }
  }
  return {
    edits,
    counts,
    cards: plans.filter((plan) => plan.edits.length > 0).length,
    truncated: total > max,
  };
}
