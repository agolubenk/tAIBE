import type { HistoryChanges } from "./decide-rollback";

// R-023 S43-1 (TB-43): the plan of a bulk rollback of one actor's edits, one
// card at a time. The plan route and the rollback call the same function: the
// plan shows what it decided, the rollback writes it (spec
// docs/specs/r023-rollback-by-actor.md «Виртуальное состояние»).

export type EditKind = "task" | "meta";

// One card_history row of the actor in the period.
export type ActorEdit = {
  id: string;
  taskId: string;
  kind: EditKind;
  actorId: string;
  // Task rows: the revision this edit replaced. Meta rows: null.
  revision: number | null;
  changes: HistoryChanges;
  createdAt: Date;
};

// The field values of one card: t_boards_task_fields(task) and
// t_boards_card_meta_fields(card_meta), or restore-meta.ts defaultFields when
// the card has no card_meta row.
export type CardState = {
  task: Record<string, unknown>;
  meta: Record<string, unknown>;
};

export type Verdict = "revert" | "already" | "conflict" | "fixed";

export type PlannedEdit = {
  historyId: string;
  taskId: string;
  kind: EditKind;
  // The fields the rollback of this edit touches, sorted by name; a folded
  // autofill adds its fields here.
  fields: string[];
  verdict: Verdict;
  // conflict and fixed: the reason from editVerdict; else null.
  reason: string | null;
  // The autofill row folded into this move (isAutofillOf); else null.
  autofillId: string | null;
  createdAt: Date;
};

export type CardPlan = {
  taskId: string;
  // Every edit of the card, newest first (createdAt desc; the input order
  // breaks ties). A folded autofill row is not an edit of its own.
  edits: PlannedEdit[];
  // What the rollback writes, per kind: each field a revert edit touched,
  // with its value in the final virtual state, if that value differs from
  // the current one (isDeepStrictEqual). Empty object: no write of that kind.
  restore: CardState;
};

// TB-43 leaf (label `local`): the body is the leaf's work; the contract is
// this comment and the types above.
//
// `edits`: the actor's rows of the card `taskId`, any order. `current`: the
// card now. Steps:
// 1. Fold autofill. A task row A is folded into a task row M of the list if
//    isAutofillOf(A, M) (decide-rollback.ts). A is then not an edit of its
//    own; M carries autofillId = A.id.
// 2. Order the remaining rows by createdAt, newest first (stable).
// 3. Virtual state: start from a copy of `current`, one object per kind.
// 4. For each row, newest first, in its kind's virtual state `v`:
//    a. changes = withAutofill(M.changes, A.changes, v) for a move with a
//       folded autofill, else the row's changes.
//    b. earlierFrom: for each field f of changes, walk the older rows of the
//       same kind in the list that change f. Take each `from` while the
//       older row's `to` equals (isDeepStrictEqual) the `from` of the newer
//       link; stop at the first break. For a move with a folded autofill,
//       the walk reads M.changes merged with A.changes: a field in both goes
//       from M's `from` to A's `to`.
//    c. verdict = editVerdict(changes, v, fixed, earlierFrom), with
//       fixed = TASK_FIXED (task) or META_FIXED (meta).
//    d. revert: set v[f] = changes[f].from for each field. Other verdicts
//       leave v as it is.
//    e. fields = Object.keys(changes) sorted.
// 5. restore: per kind, the fields of the revert edits whose value in the
//    final `v` differs from `current`.
//
// Examples (title only, current "z"):
// - x→y, then y→z: both revert, restore.task = { title: "x" } (AC-3a).
// - the same rows, current "x" (rolled back before): both already, restore
//   empty (AC-3).
// - x→y by the actor, current "p" (a person changed it): conflict
//   "changed since: title".
export function planCard(
  taskId: string,
  edits: readonly ActorEdit[],
  current: CardState,
): CardPlan {
  throw new Error(
    `TB-43 leaf not done: planCard (${taskId}, ${edits.length}, ${Object.keys(current).length})`,
  );
}
