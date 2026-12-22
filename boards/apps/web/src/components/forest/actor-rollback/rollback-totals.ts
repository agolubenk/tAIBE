import type { ActorPortion } from "./actor-rollback-types";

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
  // Cards whose last portion failed, in the order they first failed.
  failedCards: { taskId: string; error: string | null }[];
  // Conflicts of all portions, one per history entry.
  conflicts: { taskId: string; historyId: string; reason: string }[];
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
  conflicts: [],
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
//   its error in place; ok === false and not in the list → append
//   { taskId, error }; ok === true → remove its taskId from the list (a
//   later portion put the card back).
// - conflicts: totals.conflicts, then each card's conflicts in order as
//   { taskId: card.taskId, historyId, reason }; skip a historyId that is
//   already in the list (a repeated card reports it again).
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
    conflicts: [],
  };

  const failedCards = totals.failedCards.map((entry) => ({ ...entry }));
  for (const card of portion.cards) {
    const at = failedCards.findIndex((entry) => entry.taskId === card.taskId);
    if (card.ok) {
      if (at >= 0) failedCards.splice(at, 1);
      continue;
    }
    const entry = { taskId: card.taskId, error: card.error };
    if (at >= 0) failedCards[at] = entry;
    else failedCards.push(entry);
  }
  next.failedCards = failedCards;

  const conflicts = totals.conflicts.map((entry) => ({ ...entry }));
  const seen = new Set(conflicts.map((entry) => entry.historyId));
  for (const card of portion.cards) {
    for (const conflict of card.conflicts) {
      if (seen.has(conflict.historyId)) continue;
      seen.add(conflict.historyId);
      conflicts.push({
        taskId: card.taskId,
        historyId: conflict.historyId,
        reason: conflict.reason,
      });
    }
  }
  next.conflicts = conflicts;

  return next;
}

export function portionStep(portion: ActorPortion): PortionStep {
  if (portion.remaining === 0) return { kind: "done" };
  if (portion.counts.reverted === 0) return { kind: "stuck" };
  return { kind: "next", expectEdits: portion.remaining };
}
