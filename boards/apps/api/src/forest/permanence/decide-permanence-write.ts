import type { ForestActorKind } from "../actor";
import type { CardWriteDecision } from "../card/decide-card-write";
import type { Permanence, PermanenceParams } from "./permanence-params";

export type PermanenceState = {
  permanence: Permanence | null;
  params: PermanenceParams | null;
};

// jsonb keeps its own key order, so a stored value and a parsed one compare by
// content, not by text.
export function sameJson(a: unknown, b: unknown) {
  return canonicalJson(a) === canonicalJson(b);
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function schedule(state: PermanenceState) {
  if (state.permanence !== "periodic" || !state.params) return null;
  return { interval: state.params.interval, from: state.params.from };
}

// Rule 2 of the TB-45 spec: three changes are the owner's decision. The
// answer names the rule; null — anyone who may write the card may make it.
export function ownerDecisionReason(
  before: PermanenceState,
  after: PermanenceState,
): string | null {
  if (
    before.permanence === after.permanence &&
    sameJson(before.params, after.params)
  ) {
    return null;
  }
  if (before.permanence === "accepted" || after.permanence === "accepted") {
    return "entering, leaving or changing accepted (the review date too) is the owner's decision (R-104)";
  }
  if (after.permanence === null) {
    return "removing the category is the owner's decision (R-105)";
  }
  if (
    after.permanence === "periodic" &&
    !sameJson(schedule(before), schedule(after))
  ) {
    return "the interval and the count of a periodic card are the owner's decision (R-102)";
  }
  return null;
}

// The owner's session writes directly. An agent asks for the owner's «да»
// with the set_permanence request; a member has no request of its own.
export function decidePermanenceWrite(
  before: PermanenceState,
  after: PermanenceState,
  actorKind: ForestActorKind,
): CardWriteDecision {
  const reason = ownerDecisionReason(before, after);
  if (reason === null || actorKind === "owner-ui") return { ok: true };
  if (actorKind === "agent") {
    return {
      ok: false,
      code: "approval_required",
      message: `${reason}: request set_permanence and wait for the owner's «да»`,
    };
  }
  return { ok: false, code: "owner_session_required", message: reason };
}

// The scheduler (S45-3) sets next_due_at again on its next run after a new
// category or a new schedule; other edits keep the date it set.
export function resetsDueDate(before: PermanenceState, after: PermanenceState) {
  return (
    before.permanence !== after.permanence ||
    !sameJson(schedule(before), schedule(after))
  );
}
