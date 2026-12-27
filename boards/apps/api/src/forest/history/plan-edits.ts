import { isDeepStrictEqual } from "node:util";

import {
  type HistoryChanges,
  isAutofillOf,
  withAutofill,
  editVerdict,
  META_FIXED,
  TASK_FIXED,
} from "./decide-rollback";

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
  // 1. Fold autofill: A (task row) folds into M when isAutofillOf(A, M).
  const autofillOf = new Map<string, string>(); // A.id -> M.id
  const folded = new Set<string>();
  for (const maybeMove of edits) {
    if (maybeMove.kind !== "task") continue;
    for (const candidate of edits) {
      if (candidate === maybeMove || folded.has(candidate.id)) continue;
      if (isAutofillOf(candidate, maybeMove) && !autofillOf.has(candidate.id)) {
        autofillOf.set(candidate.id, maybeMove.id);
        folded.add(candidate.id);
      }
    }
  }

  // 2. Remaining rows, newest first (createdAt desc, stable).
  const rows = edits
    .filter((edit) => !folded.has(edit.id))
    .slice()
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  // 3. Virtual state, one object per kind.
  const v: CardState = {
    task: { ...current.task },
    meta: { ...current.meta },
  };

  // The merged changes a row shows: the folded autofill joins its move.
  const changesOf = (row: ActorEdit): HistoryChanges => {
    const pair = [...autofillOf.entries()].find(([, m]) => m === row.id);
    const autofill = pair ? edits.find((a) => a.id === pair[0]) : undefined;
    return withAutofill(row.changes, autofill?.changes, v[row.kind]);
  };

  const planned: PlannedEdit[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const changes = changesOf(row);

    // b. earlierFrom: the `from` chain of the actor's older edits on each
    // field, unbroken (each older `to` equals the newer link's `from`).
    const earlierFrom: Record<string, readonly unknown[]> = {};
    for (const field of Object.keys(changes)) {
      const chain: unknown[] = [];
      let link: unknown = changes[field]?.from;
      for (let j = i + 1; j < rows.length; j++) {
        const older = rows[j];
        if (!older || older.kind !== row.kind) continue;
        const olderChanges = changesOf(older);
        const change = olderChanges[field];
        if (!change) continue;
        if (!isDeepStrictEqual(change.to, link)) break;
        chain.push(change.from);
        link = change.from;
      }
      earlierFrom[field] = chain;
    }

    // c-d. Verdict against the virtual state; a revert moves it back.
    const decision = editVerdict(
      changes,
      v[row.kind],
      row.kind === "task" ? TASK_FIXED : META_FIXED,
      earlierFrom,
    );
    if (decision.verdict === "revert") {
      for (const field of Object.keys(changes)) {
        v[row.kind][field] = changes[field]?.from;
      }
    }
    const autofillEntry = [...autofillOf.entries()].find(
      ([, m]) => m === row.id,
    );
    planned.push({
      historyId: row.id,
      taskId,
      kind: row.kind,
      fields: Object.keys(changes).sort(),
      verdict: decision.verdict,
      reason:
        decision.verdict === "conflict" || decision.verdict === "fixed"
          ? decision.reason
          : null,
      autofillId: autofillEntry ? autofillEntry[0] : null,
      createdAt: row.createdAt,
    });
  }

  // 5. Restore: the revert fields whose final virtual value differs from the
  // current one.
  const restore: CardState = { task: {}, meta: {} };
  for (const edit of planned) {
    if (edit.verdict !== "revert") continue;
    for (const field of edit.fields) {
      if (!isDeepStrictEqual(v[edit.kind][field], current[edit.kind][field])) {
        restore[edit.kind][field] = v[edit.kind][field];
      }
    }
  }

  // 6. A chain that ends where it started (x→y→x) writes nothing, yet every
  // edit of it is a revert: the next plan would find the same edits again and
  // a portion could spend itself on cards that never change. An edit with no
  // field in restore is already undone.
  for (const edit of planned) {
    if (edit.verdict !== "revert") continue;
    if (edit.fields.some((field) => field in restore[edit.kind])) continue;
    edit.verdict = "already";
  }

  return { taskId, edits: planned, restore };
}
