import type { WipMode, WipSettings } from "@kaneo/permissions";

// TB-268: the product's WIP limit. «В работе» is the column slug
// in-progress; normal mode allows the workspace limit, strict one card.
export function effectiveWipLimit(settings: WipSettings): number {
  return settings.mode === "strict" ? 1 : settings.limit;
}

export function wipAllows(count: number, settings: WipSettings): boolean {
  return count < effectiveWipLimit(settings);
}

export const PRIORITY_RANK: Record<string, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
  "no-priority": 4,
};

export function priorityRank(priority: string): number {
  return PRIORITY_RANK[priority] ?? 5;
}

// Higher priority = smaller rank. Only an increase is allowed.
export function raisesPriority(from: string, to: string): boolean {
  return priorityRank(to) < priorityRank(from);
}

export type WipCard = {
  id: string;
  number: number | null;
  priority: string;
  blocking: boolean;
};

// Rule 3: blocked-first, then by priority, then the lower card number.
export function orderWipQueue<T extends WipCard>(cards: readonly T[]): T[] {
  return [...cards].sort(
    (a, b) =>
      Number(b.blocking) - Number(a.blocking) ||
      priorityRank(a.priority) - priorityRank(b.priority) ||
      (a.number ?? Number.MAX_SAFE_INTEGER) -
        (b.number ?? Number.MAX_SAFE_INTEGER) ||
      a.id.localeCompare(b.id),
  );
}

export type WipStatus = {
  count: number;
  limit: number;
  mode: WipMode;
  allowed: boolean;
  queue: WipCard[];
};

export function wipStatus(
  cards: readonly WipCard[],
  settings: WipSettings,
): WipStatus {
  const limit = effectiveWipLimit(settings);
  const ordered = orderWipQueue(cards);
  return {
    count: cards.length,
    limit,
    mode: settings.mode,
    allowed: cards.length < limit,
    queue: ordered,
  };
}
