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
  throw new Error(`TB-43 leaf not done: planView (${plans.length}, ${max})`);
}
