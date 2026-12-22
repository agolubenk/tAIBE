// Why a card is on fire, by its rank in the list (list-fires.ts): hot bugs,
// urgent cards, overdue episodes of periodic cards, accepted cards due for
// review (TB-45 rule 8), then other bugs.
export const FIRE_REASONS = [
  "bug",
  "urgent",
  "episode_overdue",
  "review_due",
] as const;

export type FireReason = (typeof FIRE_REASONS)[number];

const BY_RANK: readonly FireReason[] = [
  "bug",
  "urgent",
  "episode_overdue",
  "review_due",
  "bug",
];

export function reasonOfRank(rank: number): FireReason {
  return BY_RANK[rank] ?? "bug";
}

// The date the reason counts from: the episode's due date, or the review
// date (a calendar day, read as midnight UTC). Bugs and urgent cards have none.
export function fireDueAt(
  reason: FireReason,
  dueDate: Date | null,
  reviewAt: string | null,
): Date | null {
  if (reason === "episode_overdue") return dueDate;
  if (reason === "review_due" && reviewAt) {
    const day = new Date(`${reviewAt}T00:00:00.000Z`);
    return Number.isNaN(day.getTime()) ? null : day;
  }
  return null;
}
