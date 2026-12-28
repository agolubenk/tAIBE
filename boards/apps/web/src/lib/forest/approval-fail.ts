import { failCode, type FailCode } from "@kaneo/forest";
import type { TFunction } from "i18next";

// TB-243: an approval's failReason starts with a code before the first «:».
// The owner reads the code in words; the full text stays in the details.
const FAIL_WORDS: Record<FailCode, string> = {
  queue_item_changed: "workspace:forest.approvals.failCode.queue_item_changed",
  target_gone: "workspace:forest.approvals.failCode.target_gone",
  target_felled: "workspace:forest.approvals.failCode.target_felled",
  card_is_closed: "workspace:forest.approvals.failCode.card_is_closed",
  card_not_closed: "workspace:forest.approvals.failCode.card_not_closed",
  status_gone: "workspace:forest.approvals.failCode.status_gone",
  status_not_closing: "workspace:forest.approvals.failCode.status_not_closing",
  status_closes: "workspace:forest.approvals.failCode.status_closes",
  params_mismatch: "workspace:forest.approvals.failCode.params_mismatch",
  params_missing: "workspace:forest.approvals.failCode.params_missing",
  label_gone: "workspace:forest.approvals.failCode.label_gone",
  label_deleting: "workspace:forest.approvals.failCode.label_deleting",
  unknown_action: "workspace:forest.approvals.failCode.unknown_action",
  http_400: "workspace:forest.approvals.failCode.http_400",
  http_403: "workspace:forest.approvals.failCode.http_403",
  http_404: "workspace:forest.approvals.failCode.http_404",
  http_409: "workspace:forest.approvals.failCode.http_409",
  http_410: "workspace:forest.approvals.failCode.http_410",
  reverted: "workspace:forest.approvals.failCode.reverted",
  apply_deferred: "workspace:forest.approvals.failCode.apply_deferred",
};

const UNKNOWN_WORDS = "workspace:forest.approvals.failCode.unknown";

/** The short owner-facing words for an approval's failReason. */
export function approvalFailWords(reason: string | null, t: TFunction): string {
  const code = failCode(reason);
  return t(code ? FAIL_WORDS[code] : UNKNOWN_WORDS);
}
