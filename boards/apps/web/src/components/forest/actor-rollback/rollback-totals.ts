import type { ActorCardRef, ActorPortion } from "./actor-rollback-types";

// R-023 rule 5: the panel calls the rollback portion by portion until
// `remaining` is 0 and shows the sum of all portions.

export type RollbackTotals = {
  reverted: number;
  already: number;
  conflict: number;
  fixed: number;
  failed: number;
  approvalsRejected: number;
  portions: number;
  // Cards whose last portion failed, in the order they first failed. `ref` is
  // the portion's own: the plan names only the cards of its first 500 edits.
  failedCards: {
    taskId: string;
    error: string | null;
    ref?: ActorCardRef;
  }[];
};

export const EMPTY_TOTALS: RollbackTotals = {
  reverted: 0,
  already: 0,
  conflict: 0,
  fixed: 0,
  failed: 0,
  approvalsRejected: 0,
  portions: 0,
  failedCards: [],
};

export type PortionStep =
  | { kind: "next"; expectEdits: number }
  | { kind: "done" }
  | { kind: "stuck" };

// TB-43 leaf (label `local`): the bodies are the leaf's work; the contract is
// this comment and the types above.
//
// addPortion(totals, portion) returns new totals; it changes neither input.
// - reverted, already, conflict, fixed, failed: totals + portion.counts, key
//   by key. approvalsRejected: totals + portion.approvalsRejected.
//   portions: totals.portions + 1.
// - failedCards: start from totals.failedCards. For each card of
//   portion.cards in order: ok === false and taskId in the list → replace
//   its entry in place; ok === false and not in the list → append
//   { taskId, error, ref } (ref from portion.cardRefs); ok === true → remove its taskId from the list (a
//   later portion put the card back).
//
// portionStep(portion): what the panel does after a portion.
// - portion.remaining === 0 → { kind: "done" }.
// - else portion.counts.reverted === 0 → { kind: "stuck" }: no edit went
//   back, so the next call repeats the same cards forever.
// - else → { kind: "next", expectEdits: portion.remaining }.
export function addPortion(
  totals: RollbackTotals,
  portion: ActorPortion,
): RollbackTotals {
  const next: RollbackTotals = {
    reverted: totals.reverted + portion.counts.reverted,
    already: totals.already + portion.counts.already,
    conflict: totals.conflict + portion.counts.conflict,
    fixed: totals.fixed + portion.counts.fixed,
    failed: totals.failed + portion.counts.failed,
    approvalsRejected: totals.approvalsRejected + portion.approvalsRejected,
    portions: totals.portions + 1,
    failedCards: [],
  };

  const failedCards = totals.failedCards.map((entry) => ({ ...entry }));
  for (const card of portion.cards) {
    const at = failedCards.findIndex((entry) => entry.taskId === card.taskId);
    if (card.ok) {
      if (at >= 0) failedCards.splice(at, 1);
      continue;
    }
    const entry = {
      taskId: card.taskId,
      error: card.error,
      ref: portion.cardRefs.find((ref) => ref.taskId === card.taskId),
    };
    if (at >= 0) failedCards[at] = entry;
    else failedCards.push(entry);
  }
  next.failedCards = failedCards;

  return next;
}

export function portionStep(portion: ActorPortion): PortionStep {
  if (portion.remaining === 0) return { kind: "done" };
  if (portion.counts.reverted === 0) return { kind: "stuck" };
  return { kind: "next", expectEdits: portion.remaining };
}
