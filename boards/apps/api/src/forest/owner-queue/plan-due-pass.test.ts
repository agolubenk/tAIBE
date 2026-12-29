import { describe, expect, it, vi } from "vite-plus/test";
import { type PlanStore, planPass } from "./plan-pass";
import type { BoardCard } from "./plan-types";
import {
  type QueueClient,
  type QueueCollection,
  QueueConflict,
  type QueueDoc,
  QueueRejected,
  QueueThrottled,
} from "./queue-client";
import type { OwnerQueueConfig } from "./queue-config";

const WS = "aiboards-eval";
const config: OwnerQueueConfig = {
  url: "http://queue.test",
  publicUrl: "https://queue.hrhelper.space",
  tokenFile: "/dev/null",
  tokenName: "token:t-boards",
  products: new Map([["ws-eval", "hr-helper"]]),
  plan: { products: new Map([["ws-eval", "taibe"]]) },
};
// 09:00 Moscow.
const DAY1 = new Date("2026-11-13T06:00:00Z");
const DAY2 = new Date("2026-11-14T06:00:00Z");
const DAY3 = new Date("2026-11-15T06:00:00Z");

// The console's rules for the docs the pass writes: PATCH merges and null
// removes; ifVersion must match; ifVersion 0 creates only. A later planEnd on
// a work row needs dueRef = an item naming the row, answered «move» after its
// last change, not later than its moveTo date, used once (TB-112 part 1, PR
// #156). race() — another writer moves the doc before the next write; refuse()
// — the console refuses every write of the doc with 409; reject() — with 422;
// allow() ends both; throttle() — the next write of the doc gets 429 (TB-119). agentNote of a check is 2000 at most (checkSchema). afterGet() — the owner
// acts right after the pass read a doc.
class MemQueue {
  readonly docs = new Map<string, QueueDoc>();
  readonly writes: string[] = [];
  private clock = Date.parse("2026-11-13T00:00:00Z");
  private readonly races = new Set<string>();
  private readonly refused = new Map<string, string>();
  private readonly rejected = new Set<string>();
  private readonly throttled = new Set<string>();
  // The console before TB-112 part 1 (#156): no dueRef rule, the first move of
  // a row needs basePlanEnd = its planEnd (TB-315).
  oldRule = false;
  private readonly hooks = new Map<string, () => void>();

  race(collection: QueueCollection, id: string) {
    this.races.add(`${collection}/${id}`);
  }

  refuse(collection: QueueCollection, id: string, message = "refused") {
    this.refused.set(`${collection}/${id}`, message);
  }

  reject(collection: QueueCollection, id: string) {
    this.rejected.add(`${collection}/${id}`);
  }

  throttle(collection: QueueCollection, id: string) {
    this.throttled.add(`${collection}/${id}`);
  }

  allow(collection: QueueCollection, id: string) {
    this.refused.delete(`${collection}/${id}`);
    this.rejected.delete(`${collection}/${id}`);
  }

  afterGet(collection: QueueCollection, id: string, act: () => void) {
    this.hooks.set(`${collection}/${id}`, act);
  }

  // The owner's answer; the console stamps ownerAt.
  answer(id: string, choice: string) {
    this.set("checks", id, {
      choice,
      done: true,
      ownerAt: new Date((this.clock += 1000)).toISOString(),
    });
  }

  doc(collection: QueueCollection, id: string) {
    return this.docs.get(`${collection}/${id}`);
  }

  data(collection: QueueCollection, id: string) {
    return this.doc(collection, id)?.data ?? {};
  }

  set(collection: QueueCollection, id: string, data: Record<string, unknown>) {
    const version = (this.doc(collection, id)?.version ?? 0) + 1;
    this.clock += 1000;
    this.docs.set(`${collection}/${id}`, {
      id,
      data,
      version,
      updatedAt: this.clock,
    });
  }

  private guard(
    id: string,
    before: Record<string, unknown>,
    after: Record<string, unknown>,
  ) {
    const ref = after.dueRef;
    const prev = String(before.planEnd ?? "");
    if (this.oldRule) {
      const first = prev && before.basePlanEnd === undefined;
      if (first && after.planEnd !== prev && after.basePlanEnd !== prev) {
        throw new QueueConflict("planEnd не переписывается");
      }
      return;
    }
    delete after.dueRef;
    const sent = after.basePlanEnd;
    if (before.basePlanEnd === undefined) delete after.basePlanEnd;
    else after.basePlanEnd = before.basePlanEnd;
    const next = String(after.planEnd ?? "");
    if (!prev || next <= prev) return this.sameBase(before, sent);
    const itemDoc = this.doc("items", String(ref));
    const item = itemDoc?.data ?? {};
    const check = this.data("checks", String(ref));
    const moveTo = (item.moveTo ?? {}) as Record<string, string>;
    const used = Array.isArray(before.dueRefs) ? before.dueRefs : [];
    if (
      !Array.isArray(item.rows) ||
      !item.rows.includes(id) ||
      check.choice !== "move" ||
      (itemDoc?.updatedAt ?? 0) > Date.parse(String(check.ownerAt)) ||
      !(next <= String(moveTo[id] ?? "")) ||
      used.includes(ref)
    ) {
      throw new QueueConflict("planEnd");
    }
    after.dueRefs = [...used, ref];
    if (before.basePlanEnd === undefined) after.basePlanEnd = before.planEnd;
    this.sameBase(before, sent);
  }

  // basePlanEnd is the console's own field: another sent value is refused.
  private sameBase(before: Record<string, unknown>, sent: unknown) {
    if (sent !== undefined && sent !== before.basePlanEnd) {
      throw new QueueConflict("basePlanEnd");
    }
  }

  private write(
    collection: QueueCollection,
    id: string,
    data: Record<string, unknown>,
    merge: boolean,
    ifVersion?: number,
  ): QueueDoc {
    const key = `${collection}/${id}`;
    if (this.throttled.delete(key)) {
      throw new QueueThrottled("HTTP 429 Слишком много записей");
    }
    if (this.refused.has(key))
      throw new QueueConflict(this.refused.get(key) as string);
    if (this.rejected.has(key)) {
      // As httpQueueClient words it.
      throw new QueueRejected(
        `owner queue PATCH /db/${key}: HTTP 422 too large`,
        422,
      );
    }
    if (this.races.delete(key)) {
      const moved = this.doc(collection, id);
      if (moved) this.set(collection, id, { ...moved.data });
      throw new QueueConflict("version");
    }
    const current = this.doc(collection, id);
    if (ifVersion === 0 && current) throw new QueueConflict("exists");
    if (ifVersion !== undefined && (current?.version ?? 0) !== ifVersion) {
      throw new QueueConflict("version");
    }
    if (merge && !current) throw new Error(`PATCH of a missing ${id}`);
    const next: Record<string, unknown> = merge
      ? { ...current?.data, ...data }
      : { ...data };
    for (const [key, value] of Object.entries(next)) {
      if (value === null) delete next[key];
    }
    if (collection === "work") this.guard(id, current?.data ?? {}, next);
    if (String(next.agentNote ?? "").length > 2000) {
      throw new QueueRejected("HTTP 422 agentNote is over 2000", 422);
    }
    if (collection === "work" && String(next.note ?? "").length > 600) {
      throw new QueueRejected("HTTP 422 note is over 600", 422);
    }
    this.writes.push(`${collection}/${id}`);
    this.set(collection, id, next);
    return structuredClone(this.doc(collection, id) as QueueDoc);
  }

  client(): QueueClient {
    return {
      get: async (collection, id) => {
        const doc = this.doc(collection, id);
        const read = doc ? structuredClone(doc) : null;
        const key = `${collection}/${id}`;
        this.hooks.get(key)?.();
        this.hooks.delete(key);
        return read;
      },
      put: async (collection, id, data, ifVersion) =>
        this.write(collection, id, data, false, ifVersion),
      patch: async (collection, id, data, ifVersion) =>
        this.write(collection, id, data, true, ifVersion),
      history: async () => [],
      list: async (collection) => ({
        docs: [...this.docs.entries()]
          .filter(([key]) => key.startsWith(`${collection}/`))
          .map(([, doc]) => structuredClone(doc)),
        nextOffset: null,
        truncated: false,
      }),
    };
  }
}

const card = (key: string, k = "task", s = "P2") => ({
  key,
  ws: WS,
  k,
  s,
  st: "to-do",
});
const keys = (count: number, from = 1) =>
  Array.from({ length: count }, (_, i) => `TB-${from + i}`);
const todo: BoardCard = { status: "to-do", final: false, closedAt: null };

function store(board: string[], closed: number): PlanStore {
  return {
    resolve: async () =>
      new Map(board.map((key) => [`${WS}/${key}`, todo] as const)),
    recent: async () => [],
    named: async () => [],
    abandoned: async () => new Set(),
    closed: async (products) =>
      new Map([...new Set(products.values())].map((p) => [p, closed])),
  };
}

// Pace 1 a day (14 closed). w-taibe-a: 6 open, term 14.11 → eta 19.11, late by
// 5. w-taibe-b: 2 more, term 30.11 → eta 21.11, on time.
function plan(queue: MemQueue, aCards = keys(6)) {
  queue.set("work", "w-taibe-a", {
    title: "Строка A",
    track: "taibe-boards",
    status: "doing",
    who: "agent",
    planStart: "2026-11-10",
    planEnd: "2026-11-14",
    cards: aCards.map((key) => card(key)),
  });
  queue.set("work", "w-taibe-b", {
    title: "Строка B",
    track: "taibe-boards",
    status: "planned",
    who: "agent",
    planStart: "2026-11-12",
    planEnd: "2026-11-30",
    cards: keys(2, 50).map((key) => card(key)),
  });
}

const daily = (
  queue: MemQueue,
  now: Date,
  board = [...keys(20), ...keys(2, 50)],
  closed = 14,
) =>
  planPass(
    {
      client: queue.client(),
      config,
      store: store(board, closed),
      now: () => now,
    },
    { hourly: false, daily: true },
  );

describe("TB-112: forecast and one due decision", () => {
  it("writes eta, asks once about the late rows and not again on an unchanged set", async () => {
    const queue = new MemQueue();
    plan(queue);
    const outcome = await daily(queue, DAY1);
    expect(outcome).toMatchObject({ skipped: 0, left: 0, dailyDone: true });
    expect(queue.data("work", "w-taibe-a").eta).toBe("2026-11-19");
    expect(queue.data("work", "w-taibe-b").eta).toBe("2026-11-21");
    expect(queue.data("items", "taibe-d-due-20261113")).toMatchObject({
      kind: "decision",
      rows: ["w-taibe-a"],
    });
    expect(queue.data("work", "taibe-due")).toMatchObject({
      kind: "due",
      item: "taibe-d-due-20261113",
      applied: false,
      rows: [
        {
          id: "w-taibe-a",
          planEnd: "2026-11-14",
          eta: "2026-11-19",
          lag: 5,
          cut: ["TB-6", "TB-5", "TB-4", "TB-3", "TB-2"],
        },
      ],
    });
    // The planEnd stays: only the owner's «move» shifts it.
    expect(queue.data("work", "w-taibe-a").planEnd).toBe("2026-11-14");

    // A restart runs the day again; the next day the lag grew by 1 only.
    queue.writes.length = 0;
    await daily(queue, DAY1);
    await daily(queue, DAY2);
    expect(queue.writes).toEqual([]);
    expect(queue.doc("items", "taibe-d-due-20261114")).toBeUndefined();
  });

  it("asks again on a lag +2 and archives the unanswered decision", async () => {
    const queue = new MemQueue();
    plan(queue);
    await daily(queue, DAY1);
    plan(queue, keys(7));
    await daily(queue, DAY2);
    expect(queue.data("items", "taibe-d-due-20261114").rows).toEqual([
      "w-taibe-a",
    ]);
    expect(queue.data("items", "taibe-d-due-20261113").archived).toBe(true);
    expect(queue.data("work", "taibe-due").item).toBe("taibe-d-due-20261114");
  });

  it("asks nothing and drops eta with «мало данных»", async () => {
    const queue = new MemQueue();
    plan(queue);
    queue.set("work", "w-taibe-a", {
      ...queue.data("work", "w-taibe-a"),
      eta: "2026-11-19",
    });
    await daily(queue, DAY1, undefined, 4);
    expect(queue.data("work", "w-taibe-a").eta).toBeUndefined();
    expect(queue.doc("items", "taibe-d-due-20261113")).toBeUndefined();
    expect(queue.doc("work", "taibe-due")).toBeUndefined();
  });
});

describe("TB-125: a doc the queue refuses (422) does not stop the run", () => {
  it("a refused decision item waits for tomorrow; eta is written, the day counts done", async () => {
    const queue = new MemQueue();
    plan(queue);
    queue.reject("items", "taibe-d-due-20261113");
    const outcome = await daily(queue, DAY1);
    expect(outcome).toMatchObject({ refused: 1, left: 0, dailyDone: true });
    expect(queue.data("work", "w-taibe-a").eta).toBe("2026-11-19");
    expect(queue.doc("items", "taibe-d-due-20261113")).toBeUndefined();
    // No state points to an item that is not there.
    expect(queue.doc("work", "taibe-due")).toBeUndefined();
    // The next day asks with its own item.
    queue.allow("items", "taibe-d-due-20261113");
    await daily(queue, DAY2);
    expect(queue.data("work", "taibe-due")).toMatchObject({
      item: "taibe-d-due-20261114",
      applied: false,
    });
  });

  it("a refused state archives the new item: no answer is lost to it", async () => {
    const queue = new MemQueue();
    plan(queue);
    queue.reject("work", "taibe-due");
    const outcome = await daily(queue, DAY1);
    expect(outcome).toMatchObject({ refused: 1, dailyDone: true });
    expect(queue.data("items", "taibe-d-due-20261113").archived).toBe(true);
    expect(queue.doc("work", "taibe-due")).toBeUndefined();
  });

  it("a refused eta row is skipped; the other rows and the decision are written", async () => {
    const queue = new MemQueue();
    plan(queue);
    queue.reject("work", "w-taibe-b");
    const outcome = await daily(queue, DAY1);
    expect(outcome).toMatchObject({ refused: 1, dailyDone: true });
    expect(queue.data("work", "w-taibe-a").eta).toBe("2026-11-19");
    expect(queue.data("work", "w-taibe-b").eta).toBeUndefined();
    expect(queue.data("work", "taibe-due")).toMatchObject({
      item: "taibe-d-due-20261113",
    });
  });
});

describe("TB-112: the owner's answer", () => {
  async function answered(choice: string, backlog = true) {
    const queue = new MemQueue();
    plan(queue);
    if (backlog) {
      queue.set("work", "w-taibe-tb-backlog", {
        title: "Бэклог",
        track: "taibe-boards",
        status: "planned",
        who: "agent",
        cards: [card("TB-99")],
      });
    }
    await daily(queue, DAY1);
    queue.answer("taibe-d-due-20261113", choice);
    return queue;
  }
  // Every 5 minutes, not daily.
  const run = (queue: MemQueue, now = DAY2) =>
    planPass(
      {
        client: queue.client(),
        config,
        store: store([...keys(20), ...keys(2, 50)], 14),
        now: () => now,
      },
      { hourly: false, daily: false },
    );

  it("move: planEnd = eta under the decision's ref, once", async () => {
    const queue = await answered("move");
    await run(queue);
    expect(queue.data("work", "w-taibe-a")).toMatchObject({
      planEnd: "2026-11-19",
      basePlanEnd: "2026-11-14",
      dueRefs: ["taibe-d-due-20261113"],
    });
    expect(queue.data("work", "w-taibe-a")).not.toHaveProperty("dueRef");
    expect(queue.data("items", "taibe-d-due-20261113").archived).toBe(true);
    expect(queue.data("work", "taibe-due")).toMatchObject({
      applied: true,
      choice: "move",
    });
    queue.writes.length = 0;
    await run(queue, DAY3);
    expect(queue.writes).toEqual([]);
  });

  it("keep: the cut cards go to the backlog row of the direction, once", async () => {
    const queue = await answered("keep");
    await run(queue);
    const cardsOf = (id: string) =>
      (queue.data("work", id).cards as { key: string }[]).map((c) => c.key);
    expect(cardsOf("w-taibe-a")).toEqual(["TB-1"]);
    expect(cardsOf("w-taibe-tb-backlog")).toEqual([
      "TB-99",
      "TB-2",
      "TB-3",
      "TB-4",
      "TB-5",
      "TB-6",
    ]);
    expect(queue.data("work", "w-taibe-a").planEnd).toBe("2026-11-14");
    expect(queue.data("work", "taibe-due")).toMatchObject({
      applied: true,
      choice: "keep",
    });
    queue.writes.length = 0;
    await run(queue, DAY3);
    expect(queue.writes).toEqual([]);
  });

  it("keep without a backlog row leaves the cards and tells the owner on the decision", async () => {
    const queue = await answered("keep", false);
    await run(queue);
    expect(queue.data("work", "w-taibe-a").cards).toHaveLength(6);
    const note =
      "В строки бэклога ушло карточек: 0. Нет строки бэклога в направлении taibe-boards — хвосты остались в строках.";
    expect(queue.data("checks", "taibe-d-due-20261113")).toMatchObject({
      agentStatus: "done",
      agentNote: note,
    });
    expect(queue.data("work", "taibe-due")).toMatchObject({
      applied: true,
      note,
    });
  });

  it("red: nothing moves; the decision is archived and applied", async () => {
    const queue = await answered("red");
    const before = structuredClone(queue.data("work", "w-taibe-a"));
    await run(queue);
    expect(queue.data("work", "w-taibe-a")).toEqual(before);
    expect(queue.data("items", "taibe-d-due-20261113").archived).toBe(true);
    expect(queue.data("work", "taibe-due")).toMatchObject({
      applied: true,
      choice: "red",
    });
    // The same late rows next day: «оставить красными» is not asked again.
    queue.writes.length = 0;
    await daily(queue, DAY2);
    expect(queue.doc("items", "taibe-d-due-20261114")).toBeUndefined();
  });

  it("an unanswered decision changes nothing", async () => {
    const queue = new MemQueue();
    plan(queue);
    await daily(queue, DAY1);
    queue.writes.length = 0;
    await run(queue);
    expect(queue.writes).toEqual([]);
  });
});

// Control on fda3e5bc3: the answer applies what the owner read in the item,
// never the agent's state doc; a failed write never loses a card or a day.
describe("TB-112: the answer follows the item the owner read", () => {
  const backlogRow = (queue: MemQueue, id = "w-taibe-tb-backlog") =>
    queue.set("work", id, {
      title: "Бэклог",
      track: "taibe-boards",
      status: "planned",
      who: "agent",
      cards: [card("TB-99")],
    });
  async function decided(withBacklog = true) {
    const queue = new MemQueue();
    plan(queue);
    if (withBacklog) backlogRow(queue);
    await daily(queue, DAY1);
    return queue;
  }
  const ITEM = "taibe-d-due-20261113";
  const run = (queue: MemQueue, now = DAY2, cfg = config) =>
    planPass(
      {
        client: queue.client(),
        config: cfg,
        store: store([...keys(20), ...keys(2, 50)], 14),
        now: () => now,
      },
      { hourly: false, daily: false },
    );
  const cardsOf = (queue: MemQueue, id: string) =>
    (queue.data("work", id).cards as { key: string }[]).map((c) => c.key);
  const editState = (
    queue: MemQueue,
    edit: (row: Record<string, unknown>) => void,
  ) => {
    const state = structuredClone(queue.data("work", "taibe-due"));
    for (const row of state.rows as Record<string, unknown>[]) edit(row);
    queue.set("work", "taibe-due", state);
  };

  it("puts the move date and the cut cards into the item", async () => {
    const queue = await decided();
    expect(queue.data("items", ITEM)).toMatchObject({
      rows: ["w-taibe-a"],
      moveTo: { "w-taibe-a": "2026-11-19" },
      due: [{ id: "w-taibe-a", cut: ["TB-6", "TB-5", "TB-4", "TB-3", "TB-2"] }],
      source: "t-boards (TB-112)",
    });
  });

  it("move: the date comes from the item, not from the state doc", async () => {
    const queue = await decided();
    editState(queue, (row) => {
      row.eta = "2026-12-31";
    });
    queue.answer(ITEM, "move");
    await run(queue);
    expect(queue.data("work", "w-taibe-a").planEnd).toBe("2026-11-19");
    expect(queue.data("checks", ITEM)).toMatchObject({
      agentStatus: "done",
      agentNote: "Перенесено строк: 1.",
    });
  });

  it("keep: the cut cards come from the item, not from the state doc", async () => {
    const queue = await decided();
    editState(queue, (row) => {
      row.cut = ["TB-1", "TB-2"];
    });
    queue.answer(ITEM, "keep");
    await run(queue);
    expect(cardsOf(queue, "w-taibe-a")).toEqual(["TB-1"]);
    expect(cardsOf(queue, "w-taibe-tb-backlog")).toEqual([
      "TB-99",
      "TB-2",
      "TB-3",
      "TB-4",
      "TB-5",
      "TB-6",
    ]);
  });

  it("a replayed answer applies nothing: the spent item is archived", async () => {
    const queue = await decided();
    queue.answer(ITEM, "move");
    await run(queue);
    // The agent turns the state back to «not applied» on the same item.
    queue.set("work", "taibe-due", {
      ...queue.data("work", "taibe-due"),
      applied: false,
    });
    queue.set("work", "w-taibe-a", {
      ...queue.data("work", "w-taibe-a"),
      planEnd: "2026-11-14",
    });
    queue.writes.length = 0;
    await run(queue, DAY3);
    expect(queue.data("work", "w-taibe-a").planEnd).toBe("2026-11-14");
    expect(queue.writes).toEqual(["work/taibe-due"]);
    expect(queue.data("work", "taibe-due")).toMatchObject({
      applied: true,
      note: `решение ${ITEM} в архиве или не найдено — не применяю`,
    });
  });

  it("an item changed after the answer is not applied, and the next day asks again", async () => {
    const queue = await decided();
    queue.answer(ITEM, "move");
    queue.set("items", ITEM, {
      ...queue.data("items", ITEM),
      moveTo: { "w-taibe-a": "2026-12-31" },
    });
    await run(queue);
    expect(queue.data("work", "w-taibe-a").planEnd).toBe("2026-11-14");
    expect(queue.data("items", ITEM).archived).toBe(true);
    expect(queue.data("work", "taibe-due")).toMatchObject({
      applied: true,
      rows: [],
    });
    await daily(queue, DAY2);
    expect(queue.data("items", "taibe-d-due-20261114").rows).toEqual([
      "w-taibe-a",
    ]);
  });

  it("keep: a 409 on the backlog row keeps every card; the next run finishes", async () => {
    const queue = await decided();
    queue.answer(ITEM, "keep");
    queue.race("work", "w-taibe-tb-backlog");
    await run(queue);
    expect(cardsOf(queue, "w-taibe-a")).toHaveLength(6);
    expect(cardsOf(queue, "w-taibe-tb-backlog")).toEqual(["TB-99"]);
    expect(queue.data("work", "taibe-due").applied).toBe(false);
    await run(queue);
    expect(cardsOf(queue, "w-taibe-a")).toEqual(["TB-1"]);
    expect(cardsOf(queue, "w-taibe-tb-backlog")).toHaveLength(6);
    expect(queue.data("work", "taibe-due").applied).toBe(true);
  });

  it("keep never puts a card into another product's backlog row", async () => {
    const queue = await decided(false);
    // An HR row of the same direction (no prefix: hr-helper).
    backlogRow(queue, "w-boards-backlog");
    const both: OwnerQueueConfig = {
      ...config,
      plan: {
        products: new Map([
          ["ws-eval", "taibe"],
          ["ws-hr", "hr-helper"],
        ]),
      },
    };
    queue.answer(ITEM, "keep");
    await run(queue, DAY2, both);
    expect(cardsOf(queue, "w-boards-backlog")).toEqual(["TB-99"]);
    expect(cardsOf(queue, "w-taibe-a")).toHaveLength(6);
    expect(String(queue.data("checks", ITEM).agentNote)).toContain(
      "Нет строки бэклога в направлении taibe-boards",
    );
  });

  it("move: a race waits for the next run", async () => {
    const queue = await decided();
    queue.answer(ITEM, "move");
    queue.race("work", "w-taibe-a");
    await run(queue);
    expect(queue.data("work", "w-taibe-a").planEnd).toBe("2026-11-14");
    expect(queue.data("work", "taibe-due").applied).toBe(false);
    await run(queue);
    expect(queue.data("work", "w-taibe-a").planEnd).toBe("2026-11-19");
    expect(queue.data("work", "taibe-due").applied).toBe(true);
  });

  it("move: a move the queue refuses is told to the owner and the answer closes", async () => {
    const queue = await decided();
    queue.answer(ITEM, "move");
    queue.refuse("work", "w-taibe-a");
    await run(queue);
    expect(queue.data("work", "w-taibe-a").planEnd).toBe("2026-11-14");
    expect(queue.data("checks", ITEM).agentNote).toBe(
      "Перенесено строк: 0. Очередь не приняла перенос: «Строка A» — срок остался прежним. Причина: refused",
    );
    expect(queue.data("items", ITEM).archived).toBe(true);
    expect(queue.data("work", "taibe-due").applied).toBe(true);
  });

  it("the item written but not the state: the next run points the state to it", async () => {
    const queue = new MemQueue();
    plan(queue);
    queue.race("work", "taibe-due");
    const first = await daily(queue, DAY1);
    expect(first.dailyDone).toBe(false);
    expect(queue.doc("items", ITEM)).toBeDefined();
    expect(queue.doc("work", "taibe-due")).toBeUndefined();
    const second = await daily(queue, DAY1);
    expect(second.dailyDone).toBe(true);
    expect(queue.data("work", "taibe-due")).toMatchObject({
      item: ITEM,
      applied: false,
      rows: [{ id: "w-taibe-a", eta: "2026-11-19" }],
    });
  });

  it("a 429 between the item and the state: the day runs again and points the state to it", async () => {
    const queue = new MemQueue();
    plan(queue);
    queue.throttle("work", "taibe-due");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = await daily(queue, DAY1);
    warn.mockRestore();
    expect(first).toMatchObject({ dailyDone: false, refused: 0 });
    expect(first.left).toBeGreaterThan(0);
    expect(queue.data("items", ITEM).archived).toBeUndefined();
    expect(queue.doc("work", "taibe-due")).toBeUndefined();
    const second = await daily(queue, DAY1);
    expect(second.dailyDone).toBe(true);
    expect(queue.data("work", "taibe-due")).toMatchObject({
      item: ITEM,
      rows: [{ id: "w-taibe-a", eta: "2026-11-19" }],
    });
  });

  it("the daily run after an applied move asks nothing: the row is on time", async () => {
    const queue = await decided();
    queue.answer(ITEM, "move");
    await run(queue);
    queue.writes.length = 0;
    await daily(queue, DAY2);
    await daily(queue, DAY3);
    expect(queue.doc("items", "taibe-d-due-20261114")).toBeUndefined();
    expect(queue.doc("items", "taibe-d-due-20261115")).toBeUndefined();
    expect(queue.data("work", "taibe-due").applied).toBe(true);
    expect(queue.data("work", "w-taibe-a").planEnd).toBe("2026-11-19");
  });

  it("a refused write (422) closes the answer unapplied, tells the owner, and the run goes on", async () => {
    const queue = await decided();
    queue.answer(ITEM, "keep");
    queue.reject("work", "w-taibe-tb-backlog");
    await expect(run(queue)).resolves.toMatchObject({ left: 0 });
    expect(cardsOf(queue, "w-taibe-a")).toEqual(keys(6));
    expect(queue.data("checks", ITEM).agentStatus).toBe("done");
    const note = String(queue.data("checks", ITEM).agentNote);
    expect(note).toContain("Ответ не применён: очередь отказала в записи");
    expect(note).toContain("Срок и строки не менялись.");
    // As an applied answer: the item is archived (a second answer there would
    // be lost), the state closes with no rows.
    expect(queue.data("items", ITEM).archived).toBe(true);
    expect(queue.data("work", "taibe-due")).toMatchObject({
      applied: true,
      rows: [],
    });
    // Closed: the next runs do not try again every 5 minutes.
    queue.writes.length = 0;
    await run(queue, DAY3);
    expect(queue.writes).toEqual([]);
    // The next daily run asks again from the actual plan.
    queue.allow("work", "w-taibe-tb-backlog");
    await daily(queue, DAY3);
    expect(queue.data("items", "taibe-d-due-20261115")).toMatchObject({
      rows: ["w-taibe-a"],
    });
    expect(queue.data("work", "taibe-due")).toMatchObject({
      item: "taibe-d-due-20261115",
      applied: false,
    });
  });

  it("a refusal midway names the rows already written", async () => {
    const queue = await decided();
    queue.answer(ITEM, "keep");
    // keep writes the backlog row first, then the row that loses the cards.
    queue.reject("work", "w-taibe-a");
    await run(queue);
    expect(cardsOf(queue, "w-taibe-tb-backlog")).toHaveLength(6);
    expect(cardsOf(queue, "w-taibe-a")).toEqual(keys(6));
    const note = String(queue.data("checks", ITEM).agentNote);
    expect(note).toContain(
      "До отказа уже изменены строки: «Бэклог»; остальные — нет.",
    );
    expect(note).not.toContain("не менялись");
    expect(queue.data("work", "taibe-due")).toMatchObject({
      applied: true,
      rows: [],
    });
  });

  it("an answer that comes during the run is not lost to the new decision", async () => {
    const queue = await decided();
    plan(queue, keys(7));
    // The owner answers right after the answer pass read the old decision.
    queue.afterGet("checks", ITEM, () => queue.answer(ITEM, "move"));
    const first = await daily(queue, DAY2);
    expect(first.dailyDone).toBe(false);
    expect(queue.data("items", ITEM).archived).toBeUndefined();
    expect(queue.doc("items", "taibe-d-due-20261114")).toBeUndefined();
    // The next run applies it first.
    await daily(queue, DAY2);
    expect(queue.data("work", "w-taibe-a")).toMatchObject({
      planEnd: "2026-11-19",
      dueRefs: [ITEM],
    });
    expect(queue.data("items", ITEM).archived).toBe(true);
  });
});

// 08.12: «перенести» for 12 rows of hr-helper. Five rows had been moved before
// (basePlanEnd set), seven had not: the console refused those, their titles made
// the state note longer than 600, and that 422 closed the answer as «not applied».
describe("TB-315: «перенести» for 12 rows with long titles", () => {
  const ITEM = "taibe-d-due-20261113";
  const ids = Array.from({ length: 12 }, (_, i) => `w-taibe-r${i + 10}`);
  function twelve(oldRule: boolean) {
    const queue = new MemQueue();
    queue.oldRule = oldRule;
    ids.forEach((id, i) => {
      queue.set("work", id, {
        title: `Строка ${id} ${"т".repeat(150)}`,
        track: "taibe-boards",
        status: "doing",
        planEnd: "2026-11-14",
        ...(i < 5 ? { basePlanEnd: "2026-11-10" } : {}),
      });
    });
    queue.set("items", ITEM, {
      kind: "decision",
      source: "t-boards (TB-112)",
      rows: ids,
      moveTo: Object.fromEntries(ids.map((id) => [id, "2026-11-25"])),
      due: ids.map((id) => ({
        id,
        planEnd: "2026-11-14",
        eta: "2026-11-25",
        lag: 11,
        cut: [],
      })),
    });
    queue.set("work", "taibe-due", {
      kind: "due",
      item: ITEM,
      at: DAY1.toISOString(),
      rows: [],
      applied: false,
    });
    queue.answer(ITEM, "move");
    return queue;
  }
  const run = async (queue: MemQueue) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      return await planPass(
        {
          client: queue.client(),
          config,
          store: store([], 14),
          now: () => DAY1,
        },
        { hourly: false, daily: false },
      );
    } finally {
      warn.mockRestore();
    }
  };
  const ends = (queue: MemQueue) =>
    ids.map((id) => queue.data("work", id).planEnd);
  const base = (queue: MemQueue) =>
    ids.map((id) => queue.data("work", id).basePlanEnd);
  const BASES = ids.map((_, i) => (i < 5 ? "2026-11-10" : "2026-11-14"));

  it.each([
    ["before TB-112", true],
    ["after TB-112", false],
  ])("moves every row on a console %s", async (_, oldRule) => {
    const queue = twelve(oldRule);
    const outcome = await run(queue);
    expect(ends(queue)).toEqual(ids.map(() => "2026-11-25"));
    expect(base(queue)).toEqual(BASES);
    expect(outcome.refused).toBe(0);
    expect(queue.data("checks", ITEM)).toMatchObject({
      agentStatus: "done",
      agentNote: "Перенесено строк: 12.",
    });
    expect(queue.data("work", "taibe-due")).toMatchObject({
      applied: true,
      choice: "move",
    });
  });

  it("names every refused row and closes the state within its 600 characters", async () => {
    const queue = twelve(false);
    for (const id of ids.slice(5)) queue.refuse("work", id);
    await run(queue);
    expect(ends(queue).filter((end) => end === "2026-11-25")).toHaveLength(5);
    const note = String(queue.data("checks", ITEM).agentNote);
    expect(note.startsWith("Перенесено строк: 5.")).toBe(true);
    for (const id of ids.slice(5)) expect(note).toContain(id);
    expect(note).toContain("Причина: refused");
    expect(queue.data("work", "taibe-due")).toMatchObject({
      applied: true,
      choice: "move",
    });
    expect(String(queue.data("work", "taibe-due").note)).toHaveLength(600);
  });

  it("a 422 on one row leaves the other eleven moved and is told", async () => {
    const queue = twelve(false);
    queue.reject("work", ids[3] as string);
    const outcome = await run(queue);
    expect(ends(queue).filter((end) => end === "2026-11-25")).toHaveLength(11);
    expect(outcome.refused).toBe(1);
    const note = String(queue.data("checks", ITEM).agentNote);
    expect(note).toContain("Перенесено строк: 11.");
    expect(note).toContain(ids[3]);
    expect(note).toContain("Причина: too large");
    expect(note).not.toContain("HTTP");
  });

  it("twelve refused rows close in one run: one probe, then one try a row", async () => {
    const queue = twelve(false);
    for (const id of ids) queue.refuse("work", id);
    const outcome = await run(queue);
    expect(outcome).toMatchObject({ skipped: 13, left: 0 });
    expect(queue.data("work", "taibe-due").applied).toBe(true);
  });

  it("names the rows of each reason", async () => {
    const queue = twelve(false);
    queue.refuse("work", ids[1] as string);
    queue.reject("work", ids[2] as string);
    queue.reject("work", ids[4] as string);
    await run(queue);
    const parts = String(queue.data("checks", ITEM).agentNote).split(
      "Очередь не приняла перенос: ",
    );
    expect(parts).toHaveLength(3);
    expect(parts[1]).toMatch(new RegExp(`${ids[1]}.*Причина: refused`));
    expect(parts[2]).toMatch(
      new RegExp(`${ids[2]}.*${ids[4]}.*Причина: too large`),
    );
  });

  it("a row that left the plan is named", async () => {
    const queue = twelve(false);
    queue.docs.delete(`work/${ids[7]}`);
    await run(queue);
    expect(queue.data("checks", ITEM).agentNote).toBe(
      `Перенесено строк: 11. Уже нет в плане строк: ${ids[7]}.`,
    );
  });

  it("groups refusals that differ only by the row's own term date", async () => {
    const queue = twelve(false);
    const pair = [
      { id: ids[0] as string, term: "2026-11-13" },
      { id: ids[1] as string, term: "2026-11-15" },
    ];
    for (const { id, term } of pair) {
      queue.set("work", id, { ...queue.data("work", id), planEnd: term });
      queue.refuse(
        "work",
        id,
        `owner queue PATCH /db/work/${id}: HTTP 409 planEnd не переписывается. Сдвиг срока позже «${term}» — только по ответу владельца`,
      );
    }
    await run(queue);
    const note = String(queue.data("checks", ITEM).agentNote);
    expect(note.startsWith("Перенесено строк: 10.")).toBe(true);
    expect(note.split("Очередь не приняла перенос: ")).toHaveLength(2);
    for (const { id } of pair) expect(note).toContain(id);
    expect(note).toContain("Сдвиг срока позже «срок строки»");
  });
});

// 27.11: «Держать срок» was recommended for five rows of hr-helper, moved no
// card, and the decision closed: the rows stayed late and nobody asked again.
describe("TB-269: «Держать срок» that leaves rows late", () => {
  const ITEM = "taibe-d-due-20261113";
  const NEXT = "taibe-d-due-20261114";
  const optionIds = (queue: MemQueue, id: string) =>
    (queue.data("items", id).options as { id: string }[]).map((o) => o.id);
  const allTasks = (queue: MemQueue) =>
    queue.set("work", "w-taibe-all", {
      title: "Доски: задачи — без срока",
      track: "taibe-boards",
      status: "planned",
      who: "agent",
      cards: [],
    });

  it("is not offered in a direction without a backlog row", async () => {
    const queue = new MemQueue();
    plan(queue);
    await daily(queue, DAY1);
    expect(optionIds(queue, ITEM)).toEqual(["move", "red"]);
  });

  it("moves the tail to a row that is a backlog by its title", async () => {
    const queue = new MemQueue();
    plan(queue);
    allTasks(queue);
    await daily(queue, DAY1);
    expect(optionIds(queue, ITEM)[0]).toBe("keep");
    expect(queue.data("items", ITEM).due).toMatchObject([
      { id: "w-taibe-a", to: "w-taibe-all" },
    ]);
    queue.answer(ITEM, "keep");
    await daily(queue, DAY2);
    expect(queue.data("work", "w-taibe-all").cards).toHaveLength(5);
    expect(queue.data("work", "w-taibe-a").cards).toHaveLength(1);
  });

  it("keeps the cards when the backlog row appeared after the question", async () => {
    const queue = new MemQueue();
    plan(queue);
    await daily(queue, DAY1);
    expect(queue.data("items", ITEM).due).toMatchObject([{ id: "w-taibe-a" }]);
    expect(
      (queue.data("items", ITEM).due as Record<string, unknown>[])[0],
    ).not.toHaveProperty("to");
    allTasks(queue);
    queue.answer(ITEM, "keep");
    await daily(queue, DAY2);
    expect(queue.data("work", "w-taibe-a").cards).toHaveLength(6);
    expect(queue.data("work", "w-taibe-all").cards).toHaveLength(0);
    expect(queue.data("items", ITEM).archived).toBe(true);
    expect(queue.data("work", "taibe-due")).toMatchObject({
      item: NEXT,
      applied: false,
    });
    expect(queue.data("items", NEXT).due).toMatchObject([
      { id: "w-taibe-a", to: "w-taibe-all" },
    ]);
    expect(String(queue.data("items", NEXT).body)).toMatch(
      /^Прошлый ответ применён не полностью\. .*Нет строки бэклога/,
    );
  });

  it("applied in part: the next day asks again and says what is left", async () => {
    const queue = new MemQueue();
    plan(queue);
    allTasks(queue);
    await daily(queue, DAY1);
    // The backlog row closed between the question and the answer.
    queue.set("work", "w-taibe-all", {
      ...queue.data("work", "w-taibe-all"),
      status: "done",
    });
    queue.answer(ITEM, "keep");
    await daily(queue, DAY2);
    expect(queue.data("work", "w-taibe-a").cards).toHaveLength(6);
    expect(queue.data("items", ITEM).archived).toBe(true);
    expect(queue.data("work", "taibe-due")).toMatchObject({
      item: NEXT,
      applied: false,
    });
    expect(String(queue.data("items", NEXT).body)).toMatch(
      /^Прошлый ответ применён не полностью\. .*Нет строки бэклога/,
    );
    expect(optionIds(queue, NEXT)).toEqual(["move", "red"]);
  });
});
