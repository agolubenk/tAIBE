import { isDeepStrictEqual } from "node:util";

export type FieldChange = { from: unknown; to: unknown };
export type HistoryChanges = Record<string, FieldChange>;

export type RollbackDecision =
  | { ok: true; restore: Record<string, unknown> }
  | { ok: false; reason: string };

// A rollback undoes one edit: each field it changed goes back to the value
// before it. A field changed again since is a conflict, so a rollback never
// drops a later edit; undo that one first. `fixed` names fields this path
// cannot restore, with the reason.
export function decideRollback(
  changes: HistoryChanges,
  current: Record<string, unknown>,
  fixed: Record<string, string> = {},
): RollbackDecision {
  const fields = Object.keys(changes);
  const blocked = fields.find((field) => field in fixed);
  if (blocked) return { ok: false, reason: `${blocked}: ${fixed[blocked]}` };
  const changedAgain = fields.filter(
    (field) => !isDeepStrictEqual(current[field], changes[field]?.to),
  );
  if (changedAgain.length > 0) {
    return {
      ok: false,
      reason: `changed again since: ${changedAgain.join(", ")}; roll back the later edit first`,
    };
  }
  return {
    ok: true,
    restore: Object.fromEntries(
      fields.map((field) => [field, changes[field]?.from]),
    ),
  };
}

// The fields a rollback cannot restore, with the reason (R-023 «fixed»).
export const TASK_FIXED: Readonly<Record<string, string>> = {
  projectId: "the card moved to another project; move it back first",
};

export const META_FIXED: Readonly<Record<string, string>> = {
  notionPageId: "mirror fields come from Notion; the next import sets them",
  notionStatus: "mirror fields come from Notion; the next import sets them",
  fingerprint:
    "the finding route sets it once; a rollback would split a finding",
  findingSource: "the finding route sets it once with the fingerprint",
};

// The verdict on one edit of a bulk rollback (R-023 S43-1, spec
// docs/specs/r023-rollback-by-actor.md «Вердикт правки»).
export type EditVerdict =
  | { verdict: "revert" }
  | { verdict: "already" }
  | { verdict: "conflict"; reason: string }
  | { verdict: "fixed"; reason: string };

// TB-43 leaf (label `local`): the body is the leaf's work; the contract is
// this comment and the type above.
//
// Judges one edit against the card state `state` (the virtual state of the
// plan, plan-edits.ts). Fields compare with isDeepStrictEqual, as in
// decideRollback. In this order:
// 1. A field of the edit is in `fixed` → { verdict: "fixed", reason:
//    "<field>: <fixed[field]>" } for the first such field in the key order of
//    `changes`.
// 2. Every field of the edit holds its `to` → { verdict: "revert" }. A field
//    whose `from` equals its `to` counts here.
// 3. Every field holds its `from`, or a value from `earlierFrom[field]` (the
//    `from` of the actor's older edits in an unbroken chain on that field,
//    plan-edits.ts) → { verdict: "already" }.
// 4. Else { verdict: "conflict", reason }. The reason is
//    "changed since: <f1>, <f2>" with the fields that hold neither value, in
//    the key order of `changes`. If there are no such fields (some fields
//    hold `to` and the others `from`), the reason is
//    "partly rolled back: <the fields that hold from>".
// An edit without fields is "already".
export function editVerdict(
  changes: HistoryChanges,
  state: Record<string, unknown>,
  fixed: Readonly<Record<string, string>> = {},
  earlierFrom: Readonly<Record<string, readonly unknown[]>> = {},
): EditVerdict {
  const fields = Object.keys(changes);
  const blocked = fields.find((field) => field in fixed);
  if (blocked) {
    return { verdict: "fixed", reason: `${blocked}: ${fixed[blocked]}` };
  }
  if (fields.length === 0) return { verdict: "already" };
  const holdsTo = fields.filter((field) =>
    isDeepStrictEqual(state[field], changes[field]?.to),
  );
  if (holdsTo.length === fields.length) return { verdict: "revert" };
  const holdsFrom = fields.filter(
    (field) =>
      isDeepStrictEqual(state[field], changes[field]?.from) ||
      (earlierFrom[field] ?? []).some((value) =>
        isDeepStrictEqual(state[field], value),
      ),
  );
  if (holdsFrom.length === fields.length) return { verdict: "already" };
  const neither = fields.filter(
    (field) => !holdsTo.includes(field) && !holdsFrom.includes(field),
  );
  if (neither.length > 0) {
    return {
      verdict: "conflict",
      reason: `changed since: ${neither.join(", ")}`,
    };
  }
  return {
    verdict: "conflict",
    reason: `partly rolled back: ${holdsFrom.join(", ")}`,
  };
}

// The fields a move to a work stage fills in when they are empty
// (card-fill/fill-card.ts).
export const AUTOFILL_FIELDS: ReadonlySet<string> = new Set([
  "assigneeId",
  "startDate",
]);

type HistoryRowFacts = {
  kind: string;
  actorId: string | null;
  revision: number | null;
  changes: HistoryChanges;
};

// The autofill an agent's move caused: the very next task row (revision + 1,
// so no other write came between), by the same actor, touching only the
// autofill fields. Kaneo's own routes write rows without an actor, so a
// person's edit never counts as an agent's autofill.
export function isAutofillOf(
  next: HistoryRowFacts,
  entry: HistoryRowFacts,
): boolean {
  if (
    entry.kind !== "task" ||
    !entry.actorId ||
    entry.revision === null ||
    !("status" in entry.changes)
  ) {
    return false;
  }
  const fields = Object.keys(next.changes);
  return (
    next.kind === "task" &&
    next.actorId === entry.actorId &&
    next.revision === entry.revision + 1 &&
    fields.length > 0 &&
    fields.every((field) => AUTOFILL_FIELDS.has(field))
  );
}

// An agent's move and the autofill it caused are one action for the owner
// (R-023 AC-009, TB-69): an autofilled field that still holds the filled value
// goes back with the edit; a field someone changed since stays as it is.
export function withAutofill(
  edit: HistoryChanges,
  autofill: HistoryChanges | undefined,
  current: Record<string, unknown>,
): HistoryChanges {
  if (!autofill) return edit;
  const merged: HistoryChanges = { ...edit };
  for (const [field, change] of Object.entries(autofill)) {
    if (!isDeepStrictEqual(current[field], change.to)) continue;
    merged[field] = { from: edit[field]?.from ?? change.from, to: change.to };
  }
  return merged;
}
