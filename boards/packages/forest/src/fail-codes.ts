// The codes a failed approval's failReason starts with, before the first «:»
// (TB-243). The API ends a failed apply with one of these; the owner queue and
// t-boards say them in the owner's words.
export const FAIL_CODES = [
  "queue_item_changed",
  "target_gone",
  "target_felled",
  "card_is_closed",
  "card_not_closed",
  "status_gone",
  "status_not_closing",
  "status_closes",
  "params_mismatch",
  "params_missing",
  "label_gone",
  "label_deleting",
  "unknown_action",
  "http_400",
  "http_403",
  "http_404",
  "http_409",
  "http_410",
  "reverted",
  "apply_deferred",
] as const;

export type FailCode = (typeof FAIL_CODES)[number];

const KNOWN = new Set<string>(FAIL_CODES);

/** The known code of a failReason, or null for an unknown one. */
export function failCode(reason: string | null): FailCode | null {
  if (!reason) return null;
  const code = reason.split(":")[0] ?? reason;
  return KNOWN.has(code) ? (code as FailCode) : null;
}
