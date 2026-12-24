import { HTTPException } from "hono/http-exception";

export type ForestErrorCode =
  | "lease_conflict"
  | "lease_stale"
  | "lease_missing"
  | "revision_conflict"
  | "felled"
  | "approval_required"
  | "approval_mismatch"
  | "approval_pending"
  | "approval_closed"
  | "agent_forbidden"
  | "owner_session_required"
  | "not_a_tree"
  | "cross_product"
  | "too_large"
  | "half_baked"
  | "mirror_read_only"
  | "history_conflict"
  | "card_incomplete"
  | "not_ready"
  | "actor_active"
  | "plan_changed"
  | "final_status"
  | "permanence_invalid"
  | "permanent"
  // TB-45 rule 7: a guard run goes only to a check card, a ci card takes
  // runs only from CI, and a time from the future would freeze the card.
  | "not_check"
  | "ci_card"
  | "run_in_future"
  // A2: a guard-runs key writes only for the repos it was made for.
  | "repo_not_allowed"
  // TB-146: an agent writes card fields without expectedMetaRevision.
  | "missing_meta_revision"
  // TB-268: the product already has N cards «в работе».
  | "wip_limit";

const STATUS: Record<ForestErrorCode, 400 | 403 | 409 | 410 | 413> = {
  missing_meta_revision: 400,
  not_ready: 409,
  lease_conflict: 409,
  lease_stale: 409,
  lease_missing: 409,
  revision_conflict: 409,
  felled: 410,
  approval_required: 403,
  approval_mismatch: 409,
  approval_pending: 409,
  approval_closed: 409,
  agent_forbidden: 403,
  owner_session_required: 403,
  not_a_tree: 400,
  cross_product: 400,
  too_large: 413,
  half_baked: 403,
  mirror_read_only: 403,
  history_conflict: 409,
  card_incomplete: 400,
  // R-023 S43-1: the key still writes; the plan grew since the owner read it.
  actor_active: 409,
  plan_changed: 409,
  final_status: 409,
  permanence_invalid: 400,
  permanent: 409,
  not_check: 409,
  ci_card: 409,
  run_in_future: 400,
  repo_not_allowed: 403,
  wip_limit: 409,
};

// Expected forest refusals carry a machine code so agents can branch on it.
// The code stays at the start of the message and is also the body field
// `reason` (TB-304); clients read it there instead of parsing the message.
export class ForestError extends HTTPException {
  readonly reason: ForestErrorCode;

  constructor(
    readonly code: ForestErrorCode,
    message: string,
  ) {
    super(STATUS[code], { message: `${code}: ${message}` });
    this.reason = code;
  }
}
