import type { CardMemoryKeyResult } from "@kaneo/claude-mem-reader";
import type { CardMemory, CardMemoryFinder } from "./find-card-memory";
import type { ScopeCard } from "./scope-cards";

// The tree and sector summary (TB-113, C-3): the same exact-key card memory
// asked one card at a time, at most 4 at once and within 3 s. A request still
// running at the deadline is left pending, not awaited: the endpoint keeps its
// advertised 3 s even when the proxy answers slowly.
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

const TIMEOUT = Symbol("summary timeout");
const LATE = Symbol("summary deadline passed");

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

// The summary is stale when any card it includes came from an older copy, and
// its fetchedAt is the oldest copy it used: freshness never reads better than
// the weakest card in it.
function mergeAnswer(prev: CardMemory | null, next: CardMemory): CardMemory {
  if (!prev) return next;
  if (!next.available) return next;
  if (!prev.available) return prev;
  const oldest = (a: Date | null, b: Date | null) =>
    !a ? b : !b ? a : a.getTime() <= b.getTime() ? a : b;
  return {
    available: true,
    reason: null,
    stale: prev.stale || next.stale,
    fetchedAt: oldest(prev.fetchedAt, next.fetchedAt),
    keys: [],
  };
}

async function within<T>(work: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<typeof TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMEOUT), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const NO_KEYS: CardMemory = {
  available: true,
  reason: null,
  stale: false,
  fetchedAt: null,
  keys: [],
};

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
  let timedOut = false;
  let answer: CardMemory | null = null;

  async function worker() {
    for (;;) {
      const index = next++;
      if (index >= cards.length) return;
      if (unavailable || timedOut || clock() >= deadline) {
        pending++;
        continue;
      }
      const card = cards[index] as ScopeCard;
      const remaining = deadline - clock();
      if (remaining <= 0) {
        pending++;
        continue;
      }
      const found = await within(
        (async () => {
          const keys = await deps.keysFor(card.taskId);
          if (keys.length === 0) return NO_KEYS;
          if (unavailable || clock() >= deadline) return LATE;
          return deps.find(keys, deps.roots);
        })(),
        remaining,
      );
      if (found === TIMEOUT || found === LATE) {
        if (found === TIMEOUT) timedOut = true;
        pending++;
        continue;
      }
      answer = mergeAnswer(answer, found);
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
