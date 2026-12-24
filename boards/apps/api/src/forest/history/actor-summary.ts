import type { PlannedEdit } from "./plan-edits";

// The result of one card in a rollback call. ok: the edits as the re-plan
// under the card lock decided them; the revert ones are written. Not ok: the
// card failed (lock, kaneo check); nothing of it is written.
export type CardOutcome =
  | { taskId: string; ok: true; edits: PlannedEdit[] }
  | { taskId: string; ok: false; error: string };

export type RollbackCounts = {
  reverted: number;
  already: number;
  conflict: number;
  fixed: number;
  // Cards, not edits.
  failed: number;
};

// TB-43 leaf (label `local`): the bodies are the leaf's work; the contract is
// these comments.
//
// Counts the edits of the ok outcomes by verdict (revert → reverted) and the
// not-ok outcomes as failed cards.
export function countOutcomes(
  outcomes: readonly CardOutcome[],
): RollbackCounts {
  const counts: RollbackCounts = {
    reverted: 0,
    already: 0,
    conflict: 0,
    fixed: 0,
    failed: 0,
  };
  for (const outcome of outcomes) {
    if (!outcome.ok) {
      counts.failed += 1;
      continue;
    }
    for (const edit of outcome.edits) {
      if (edit.verdict === "revert") counts.reverted += 1;
      else if (edit.verdict === "already") counts.already += 1;
      else if (edit.verdict === "conflict") counts.conflict += 1;
      else counts.fixed += 1;
    }
  }
  return counts;
}

// The detail of the journal entry card.rollback.actor (R-023 rule 7), exactly:
// "actor <actor> since <since ISO> until <until ISO | now>: reverted <n>,
// already <n>, conflict <n>, fixed <n>, failed <n>, remaining <n>"
// Example: "actor key:k1 since 2026-12-01T00:00:00.000Z until now: reverted 3,
// already 1, conflict 0, fixed 0, failed 0, remaining 0".
export function actorJournalDetail(input: {
  actor: string;
  since: Date;
  until: Date | null;
  counts: RollbackCounts;
  remaining: number;
}): string {
  const { actor, since, until, counts, remaining } = input;
  return (
    `actor ${actor} since ${since.toISOString()} ` +
    `until ${until ? until.toISOString() : "now"}: ` +
    `reverted ${counts.reverted}, already ${counts.already}, ` +
    `conflict ${counts.conflict}, fixed ${counts.fixed}, ` +
    `failed ${counts.failed}, remaining ${remaining}`
  );
}
