import { parsePermanenceParams } from "../permanence/permanence-params";
import { CONTEXT_LIMITS } from "./context-sections";

// TB-45 rule 9: every context pack carries the section, so it adds at most
// 4 KB. The budget counts the section's JSON in UTF-8 with its key and the
// «knownIssues» entry in `truncated`.
export const KNOWN_ISSUES_BYTES = 4096;
const SECTION_OVERHEAD = ',"knownIssues":[]'.length + ',"knownIssues"'.length;

// One long text must not take the place of the others.
const CUT = { title: 100, reason: 240, boundary: 120 } as const;

export type KnownIssueRow = {
  slug: string;
  number: number | null;
  title: string;
  params: unknown;
};

export type KnownIssue = {
  key: string;
  title: string;
  reason: string;
  boundary: string | null;
  reviewAt: string;
  doNotFix: true;
};

const encoder = new TextEncoder();

function cut(text: string, max: number) {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

// Params that do not pass the accepted schema are left out: the card has no
// reason or review date to show.
function toKnownIssue(row: KnownIssueRow): KnownIssue | null {
  const parsed = parsePermanenceParams("accepted", row.params);
  if (!parsed.ok) return null;
  const { reason, boundary, reviewAt } = parsed.params;
  return {
    key: `${row.slug}-${row.number ?? "?"}`,
    title: cut(row.title, CUT.title),
    reason: cut(String(reason), CUT.reason),
    boundary: typeof boundary === "string" ? cut(boundary, CUT.boundary) : null,
    reviewAt: String(reviewAt),
    doNotFix: true,
  };
}

// The rows come in order and one past the limit. Items are kept in order
// while they fit the byte budget; `cut` says some were left out.
export function fitKnownIssues(rows: KnownIssueRow[]) {
  const max = CONTEXT_LIMITS.knownIssues;
  const items: KnownIssue[] = [];
  let bytes = SECTION_OVERHEAD;
  let cutOff = rows.length > max;
  for (const row of rows.slice(0, max)) {
    const issue = toKnownIssue(row);
    if (!issue) continue;
    const size =
      encoder.encode(JSON.stringify(issue)).length + (items.length ? 1 : 0);
    if (bytes + size > KNOWN_ISSUES_BYTES) {
      cutOff = true;
      break;
    }
    items.push(issue);
    bytes += size;
  }
  return { items, cut: cutOff };
}
