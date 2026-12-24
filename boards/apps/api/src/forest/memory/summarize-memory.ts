import type { CardMemoryKeyResult } from "@kaneo/claude-mem-reader";
import type { CardMemory, CardMemoryFinder } from "./find-card-memory";
import type { ScopeCard } from "./scope-cards";

// The tree and sector summary (TB-113, C-3): the same exact-key card memory
// asked one card at a time, at most 4 at once and within 3 s. What does not
// fit stays pending instead of holding the whole summary.
export const SUMMARY_PARALLEL = 4;
export const SUMMARY_BUDGET_MS = 3_000;

export type SummarizedMemoryLine = {
  key: string;
  id: number;
  title: string | null;
  project: string;
  createdAt: string;
};

export type SummarizedCard = ScopeCard & {
  count: number;
  capped: boolean;
  latest: SummarizedMemoryLine | null;
};

export type SummarizeDeps = {
  keysFor: (taskId: string) => Promise<string[]>;
  find: CardMemoryFinder;
  roots: readonly string[];
  clock?: () => number;
  budgetMs?: number;
};

function newestLine(keys: CardMemoryKeyResult[]): SummarizedMemoryLine | null {
  let newest: SummarizedMemoryLine | null = null;
  for (const group of keys) {
    for (const line of group.latest) {
      if (!newest || line.createdAt > newest.createdAt) {
        newest = { key: group.key, ...line };
      }
    }
  }
  return newest;
}

// Only cards that have memory are listed; a card with no matching key or no
// naming observation is just not there. pending names the cards left unasked
// when the proxy was down or the 3 s budget ran out.
export async function summarizeCards(
  cards: ScopeCard[],
  deps: SummarizeDeps,
): Promise<{
  cards: SummarizedCard[];
  pending: number;
  answer: CardMemory | null;
}> {
  const clock = deps.clock ?? Date.now;
  const deadline = clock() + (deps.budgetMs ?? SUMMARY_BUDGET_MS);
  const results: (SummarizedCard | null)[] = new Array(cards.length).fill(null);
  let next = 0;
  let pending = 0;
  let unavailable = false;
  let answer: CardMemory | null = null;

  async function worker() {
    for (;;) {
      const index = next++;
      if (index >= cards.length) return;
      if (unavailable || clock() >= deadline) {
        pending++;
        continue;
      }
      const card = cards[index] as ScopeCard;
      const keys = await deps.keysFor(card.taskId);
      if (keys.length === 0) continue;
      const found = await deps.find(keys, deps.roots);
      answer = found;
      if (!found.available) {
        unavailable = true;
        pending++;
        continue;
      }
      const count = found.keys.reduce((sum, group) => sum + group.count, 0);
      if (count === 0) continue;
      results[index] = {
        ...card,
        count,
        capped: found.keys.some((group) => group.capped),
        latest: newestLine(found.keys),
      };
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(SUMMARY_PARALLEL, cards.length) }, () =>
      worker(),
    ),
  );
  return {
    cards: results.filter((card): card is SummarizedCard => card !== null),
    pending,
    answer,
  };
}
