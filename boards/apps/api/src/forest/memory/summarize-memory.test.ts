import { describe, expect, it } from "vite-plus/test";
import type { CardMemory, CardMemoryFinder } from "./find-card-memory";
import type { ScopeCard } from "./scope-cards";
import { summarizeCards } from "./summarize-memory";

const card = (id: string, index: number): ScopeCard => ({
  taskId: id,
  number: index + 1,
  title: `Card ${index + 1}`,
});

function answer(
  key: string,
  count: number,
  latest: { id: number; createdAt: string; title?: string }[] = [],
): CardMemory {
  return {
    available: true,
    reason: null,
    stale: false,
    fetchedAt: new Date(0),
    keys: [
      {
        key,
        matchedOn: "key",
        count,
        capped: false,
        latest: latest.map((line) => ({
          id: line.id,
          title: line.title ?? `About ${key}`,
          project: "tAIBE",
          createdAt: line.createdAt,
        })),
      },
    ],
  };
}

const roots = ["tAIBE"];

describe("summarizeCards (TB-113, C-3)", () => {
  it("sums a card's keys and takes the newest observation", async () => {
    const find: CardMemoryFinder = async (keys) => ({
      available: true,
      reason: null,
      stale: false,
      fetchedAt: new Date(0),
      keys: keys.map((key, index) => ({
        key,
        matchedOn: key === "t1" ? "id" : "key",
        count: index + 1,
        capped: key === "t1",
        latest: [
          {
            id: index + 1,
            title: `About ${key}`,
            project: "tAIBE",
            createdAt:
              key === "TB-1"
                ? "2026-11-14T10:00:00.000Z"
                : "2026-11-13T10:00:00.000Z",
          },
        ],
      })),
    });
    const cards = [card("t1", 0), card("t2", 1)];

    const result = await summarizeCards(cards, {
      keysFor: async (id) => (id === "t1" ? ["t1", "TB-1"] : ["t2"]),
      find,
      roots,
    });

    expect(result.pending).toBe(0);
    expect(result.cards).toEqual([
      {
        ...cards[0],
        count: 3,
        capped: true,
        latest: {
          key: "TB-1",
          id: 2,
          title: "About TB-1",
          project: "tAIBE",
          createdAt: "2026-11-14T10:00:00.000Z",
        },
      },
      {
        ...cards[1],
        count: 1,
        capped: false,
        latest: {
          key: "t2",
          id: 1,
          title: "About t2",
          project: "tAIBE",
          createdAt: "2026-11-13T10:00:00.000Z",
        },
      },
    ]);
  });

  it("leaves out cards with no keys or no naming observation", async () => {
    const asked: string[][] = [];
    const find: CardMemoryFinder = async (keys) => {
      asked.push([...keys]);
      return keys[0] === "t2" ? answer("t2", 0) : answer("t1", 2);
    };
    const cards = [card("t1", 0), card("t2", 1), card("t3", 2)];

    const result = await summarizeCards(cards, {
      keysFor: async (id) => (id === "t3" ? [] : [id]),
      find,
      roots,
    });

    expect(asked).toEqual([["t1"], ["t2"]]);
    expect(result.cards.map((entry) => entry.taskId)).toEqual(["t1"]);
    expect(result.cards[0]?.latest).toBeNull();
  });

  it("stops asking at the budget and reports the rest as pending", async () => {
    let now = 0;
    const asked: string[] = [];
    const find: CardMemoryFinder = async (keys) => {
      asked.push(keys[0] as string);
      now += 1_000;
      return answer(keys[0] as string, 1);
    };
    const cards = Array.from({ length: 6 }, (_, index) =>
      card(`t${index}`, index),
    );

    const result = await summarizeCards(cards, {
      keysFor: async (id) => [id],
      find,
      roots,
      clock: () => now,
      budgetMs: 1_000,
    });

    // The first four workers start before the budget is spent; the next two
    // find the deadline passed.
    expect(asked.length).toBeLessThanOrEqual(4);
    expect(result.cards.length + result.pending).toBe(6);
    expect(result.pending).toBeGreaterThan(0);
  });

  it("stops on an unreachable proxy and reports the rest as pending", async () => {
    let calls = 0;
    const find: CardMemoryFinder = async () => {
      calls++;
      return {
        available: false,
        reason: "worker-unreachable",
        stale: false,
        fetchedAt: null,
        keys: [],
      };
    };
    const cards = Array.from({ length: 5 }, (_, index) =>
      card(`t${index}`, index),
    );

    const result = await summarizeCards(cards, {
      keysFor: async (id) => [id],
      find,
      roots,
    });

    expect(result.answer?.available).toBe(false);
    expect(calls).toBeLessThan(5);
    expect(result.cards).toEqual([]);
    expect(result.pending).toBe(5);
  });

  it("marks the summary stale when any included card was stale, with the oldest copy", async () => {
    const find: CardMemoryFinder = async (keys) => ({
      available: true,
      reason: null,
      stale: keys[0] === "t1",
      fetchedAt:
        keys[0] === "t1"
          ? new Date("2026-01-01T00:00:00.000Z")
          : new Date("2026-02-01T00:00:00.000Z"),
      keys: [
        {
          key: keys[0] as string,
          matchedOn: "id",
          count: 1,
          capped: false,
          latest: [],
        },
      ],
    });
    const cards = [card("t1", 0), card("t2", 1)];

    const result = await summarizeCards(cards, {
      keysFor: async (id) => [id],
      find,
      roots,
    });

    expect(result.answer).toMatchObject({
      available: true,
      stale: true,
      fetchedAt: new Date("2026-01-01T00:00:00.000Z"),
    });
  });

  it("returns at the deadline without waiting for a slow lookup", async () => {
    const find: CardMemoryFinder = async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return answer("t1", 1);
    };
    const cards = [card("t1", 0)];
    const started = Date.now();

    const result = await summarizeCards(cards, {
      keysFor: async (id) => [id],
      find,
      roots,
      budgetMs: 25,
    });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(100);
    expect(result.cards).toEqual([]);
    expect(result.pending).toBe(1);
  });
});
