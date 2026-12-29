import { describe, expect, it } from "vite-plus/test";
import { type FocusPlan } from "./plan-focus";
import { focusItemId, isFocusItem } from "./plan-focus-item";
import { ownerReverts, readOwnerInputs, writeFocus } from "./plan-focus-run";
import { type PlanStore, planPass } from "./plan-pass";
import { PLAN_WRITES_PER_RUN, PlanWriter } from "./plan-writer";
import { cardUid, type RecentCard } from "./plan-types";
import {
  type QueueClient,
  type QueueCollection,
  QueueConflict,
  type QueueDoc,
  QueueRejected,
} from "./queue-client";
import type { OwnerQueueConfig } from "./queue-config";

const WS = "hr-helper-lavaeon";
const config: OwnerQueueConfig = {
  url: "https://ops.test",
  publicUrl: "https://ops.test",
  tokenFile: "/dev/null",
  tokenName: "token:t-boards",
  products: new Map([["ws-lav", "hr-helper"]]),
  plan: { products: new Map([["ws-lav", "hr-helper"]]) },
};
// 09:00 Moscow.
const DAY1 = new Date("2026-11-14T06:00:00Z");
const DAY2 = new Date("2026-11-15T06:00:00Z");

// The console's version rules: PATCH merges and null removes; ifVersion must
// match; ifVersion 0 creates only.
class MemQueue {
  readonly docs = new Map<string, QueueDoc>();
  readonly writes: string[] = [];
  // A write to an id with this start is refused, as httpQueueClient words it.
  refused: { start: string; status: number } | null = null;

  data(collection: QueueCollection, id: string) {
    return this.docs.get(`${collection}/${id}`)?.data ?? {};
  }

  set(collection: QueueCollection, id: string, data: Record<string, unknown>) {
    const key = `${collection}/${id}`;
    const version = (this.docs.get(key)?.version ?? 0) + 1;
    this.docs.set(key, { id, data, version, updatedAt: 0 });
  }

  private write(
    collection: QueueCollection,
    id: string,
    data: Record<string, unknown>,
    merge: boolean,
    ifVersion?: number,
  ) {
    if (this.refused && `${collection}/${id}`.startsWith(this.refused.start)) {
      const { status } = this.refused;
      throw new QueueRejected(
        `owner queue PUT /db/${collection}/${id}: HTTP ${status} no`,
        status,
      );
    }
    const current = this.docs.get(`${collection}/${id}`);
    if (ifVersion === 0 && current) throw new QueueConflict("exists");
    if (ifVersion !== undefined && (current?.version ?? 0) !== ifVersion) {
      throw new QueueConflict("version");
    }
    const next: Record<string, unknown> = merge
      ? { ...current?.data, ...data }
      : { ...data };
    for (const [key, value] of Object.entries(next)) {
      if (value === null) delete next[key];
    }
    this.writes.push(`${collection}/${id}`);
    this.set(collection, id, next);
    return structuredClone(this.docs.get(`${collection}/${id}`) as QueueDoc);
  }

  client(): QueueClient {
    return {
      get: async (collection, id) => {
        const doc = this.docs.get(`${collection}/${id}`);
        return doc ? structuredClone(doc) : null;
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

const card = (key: string, status = "to-do"): RecentCard => ({
  ws: WS,
  key,
  product: "hr-helper",
  title: `title ${key}`,
  bug: false,
  level: "P2",
  status,
  final: false,
  closedAt: null,
});
const CATALOG = [card("APP-1"), card("APP-2"), card("APP-9", "in-review")];
const entry = (key: string) => {
  const one = CATALOG.find((c) => c.key === key) as RecentCard;
  return { key, ws: WS, t: one.title, k: "task", s: "P2", st: one.status };
};

const store: PlanStore = {
  resolve: async () =>
    new Map(CATALOG.map((one) => [cardUid(one.ws, one.key), one])),
  recent: async () => [],
  named: async (_products, keys) =>
    CATALOG.filter((one) => keys.includes(one.key)),
  abandoned: async () => new Set(),
  closed: async () => new Map(),
};

function setup() {
  const queue = new MemQueue();
  const row = (id: string, data: Record<string, unknown>) =>
    queue.set("work", id, { track: "tails", who: "agent", ...data });
  row("w-n-inputs", { title: "Ваши вбросы", status: "doing", cards: [] });
  row("w-n-a", {
    title: "A",
    status: "planned",
    planStart: "2026-11-01",
    cards: [entry("APP-1")],
  });
  row("w-n-b", {
    title: "B",
    status: "planned",
    planStart: "2026-11-05",
    cards: [entry("APP-2")],
  });
  return queue;
}
const inbox = (queue: MemQueue, id: string, text: string, receivedAt: string) =>
  queue.set("items", id, {
    kind: "inbox",
    title: "вброс",
    inbox: { text, receivedAt },
  });

const run = (queue: MemQueue, now: Date, daily: boolean) =>
  planPass(
    { client: queue.client(), config, store, now: () => now },
    { hourly: false, daily },
  );
const cardsOf = (queue: MemQueue, id: string) =>
  ((queue.data("work", id).cards as { key: string }[]) ?? []).map((c) => c.key);

describe("TB-107 in the plan pass", () => {
  it("plans the inputs, asks once a day and archives yesterday's unanswered item", async () => {
    const queue = setup();
    inbox(queue, "i-1", "сделайте APP-9 и APP-1", "2026-11-13T10:00:00Z");
    expect(await run(queue, DAY1, true)).toMatchObject({
      skipped: 0,
      left: 0,
      dailyDone: true,
    });
    expect(cardsOf(queue, "w-n-inputs")).toEqual(["APP-9"]);
    expect(queue.data("work", "focus-hr-helper")).toMatchObject({
      kind: "focus",
      rows: ["w-n-inputs", "w-n-a"],
      day: { item: "d-hr-focus-20261114" },
    });
    expect(queue.data("items", "d-hr-focus-20261114")).toMatchObject({
      kind: "decision",
      focus: {
        rows: ["w-n-inputs", "w-n-a"],
        prev: [],
        keys: ["APP-1", "APP-9"],
      },
    });

    queue.writes.length = 0;
    await run(queue, DAY1, true);
    expect(queue.writes).toEqual([]);

    inbox(queue, "i-2", "и APP-2", "2026-11-14T12:00:00Z");
    await run(queue, DAY2, true);
    expect(queue.data("work", "focus-hr-helper")).toMatchObject({
      rows: ["w-n-inputs", "w-n-a", "w-n-b"],
      day: { item: "d-hr-focus-20261115" },
    });
    expect(queue.data("items", "d-hr-focus-20261115").focus).toMatchObject({
      prev: ["w-n-inputs", "w-n-a"],
    });
    expect(queue.data("items", "d-hr-focus-20261114").archived).toBe(true);
  });

  it("applies «вернуть» once on any run; the same inputs move nothing next day", async () => {
    const queue = setup();
    inbox(queue, "i-1", "сделайте APP-9 и APP-1", "2026-11-13T10:00:00Z");
    await run(queue, DAY1, true);
    queue.set("checks", "d-hr-focus-20261114", {
      done: true,
      choice: "revert",
      ownerAt: "2026-11-14T07:00:00.000Z",
    });
    await run(queue, new Date("2026-11-14T07:05:00Z"), false);
    expect(queue.data("work", "focus-hr-helper")).toEqual({
      kind: "focus",
      rows: [],
      at: DAY1.toISOString(),
      day: {
        date: "2026-11-14",
        moved: expect.any(Array),
        item: "d-hr-focus-20261114",
        applied: true,
      },
    });
    expect(queue.data("items", "d-hr-focus-20261114").archived).toBe(true);

    queue.writes.length = 0;
    await run(queue, new Date("2026-11-14T07:10:00Z"), false);
    await run(queue, DAY2, true);
    // TB-335: a day with the same order only refreshes the focus date.
    expect(queue.writes).toEqual(["work/focus-hr-helper"]);
    expect(queue.data("work", "focus-hr-helper")).toMatchObject({
      rows: [],
      at: DAY2.toISOString(),
    });

    inbox(queue, "i-2", "срочно APP-2", "2026-11-14T12:00:00Z");
    await run(queue, new Date("2026-11-15T07:00:00Z"), true);
    expect(queue.data("work", "focus-hr-helper").rows).toEqual(["w-n-b"]);
    expect(queue.data("items", "d-hr-focus-20261115").kind).toBe("decision");
  });

  // TB-278: a refused revert doc must not stop the run.
  it("goes on when the queue refuses the revert doc", async () => {
    const queue = setup();
    inbox(queue, "i-1", "сделайте APP-9 и APP-1", "2026-11-13T10:00:00Z");
    await run(queue, DAY1, true);
    queue.set("checks", "d-hr-focus-20261114", {
      done: true,
      choice: "revert",
      ownerAt: "2026-11-14T07:00:00.000Z",
    });
    const client = queue.client();
    const put = client.put;
    client.put = async (collection, id, data, ifVersion) => {
      if (collection === "work" && id === "focus-hr-helper") {
        throw new QueueRejected("HTTP 422 reverted.moved", 422);
      }
      return put(collection, id, data, ifVersion);
    };
    const result = await planPass(
      { client, config, store, now: () => new Date("2026-11-14T07:05:00Z") },
      { hourly: false, daily: false },
    );
    expect(result.refused).toBe(1);
    // The refusal skips the doc, not the run: the day is not marked applied,
    // so the next run retries it, and the item stays for the retry.
    expect(queue.data("work", "focus-hr-helper").day).toMatchObject({
      date: "2026-11-14",
    });
    const day = queue.data("work", "focus-hr-helper").day as
      | { applied?: boolean }
      | undefined;
    expect(day?.applied).toBeUndefined();
    expect(queue.data("items", "d-hr-focus-20261114").archived).toBeUndefined();
  });

  // TB-278 (review): a refused focus item must not leave an order that
  // points to it, nor an open decision nobody can answer.
  it("writes no order for a focus item the queue refused, and archives its decision", async () => {
    const queue = setup();
    inbox(queue, "i-1", "сделайте APP-1", "2026-11-13T10:00:00Z");
    await run(queue, DAY1, true);
    const before = queue.data("work", "focus-hr-helper");
    const itemId = (before.day as { item: string }).item;

    const client = queue.client();
    const put = client.put;
    client.put = async (collection, id, data, ifVersion) => {
      if (collection === "items" && ifVersion === 0) {
        throw new QueueRejected("HTTP 422 items.title", 422);
      }
      return put(collection, id, data, ifVersion);
    };
    inbox(queue, "i-2", "срочно APP-2", "2026-11-14T12:00:00Z");
    await planPass(
      { client, config, store, now: () => DAY2 },
      { hourly: false, daily: true },
    );
    // The old decision stays pointed to by the document, the new item was
    // never written, and no order references an id that does not exist.
    const after = queue.data("work", "focus-hr-helper");
    expect((after.day as { item: string }).item).toBe(itemId);
    // The item the refused order would have pointed to is archived: no open
    // decision without a document pointing to it.
    const pointed = `items/${(after.day as { item: string }).item}`;
    const open = [...queue.docs.keys()].filter(
      (key) =>
        key.startsWith("items/d-hr-focus-") &&
        key !== pointed &&
        queue.docs.get(key)?.data.archived !== true,
    );
    expect(open).toEqual([]);
  });

  it("closes the hand-made day of 13.11: restores nothing, its revert still holds the inputs", async () => {
    const queue = setup();
    queue.set("work", "focus-hr-helper", {
      kind: "focus",
      rows: [],
      prev: ["w-n-inputs"],
      at: "2026-11-13T14:06:24Z",
      day: {
        date: "2026-11-13",
        moved: [
          { row: "w-n-inputs", from: 1, to: null, why: "владелец: revert" },
        ],
        item: "d-hr-focus-1311",
      },
    });
    queue.set("items", "d-hr-focus-1311", {
      kind: "decision",
      title: "План HR: фокус",
      options: [{ id: "revert", label: "Вернуть" }],
    });
    queue.set("checks", "d-hr-focus-1311", {
      done: true,
      choice: "revert",
      ownerAt: "2026-11-13T12:17:02.153Z",
    });
    inbox(queue, "i-1", "сделайте APP-1", "2026-11-13T10:00:00Z");
    await run(queue, DAY1, false);
    expect(queue.data("work", "focus-hr-helper")).toEqual({
      kind: "focus",
      rows: [],
      at: "2026-11-13T14:06:24Z",
      day: {
        date: "2026-11-13",
        moved: expect.any(Array),
        item: "d-hr-focus-1311",
        applied: true,
      },
    });
    // Not an item of this server: the pass does not archive it.
    expect(queue.data("items", "d-hr-focus-1311").archived).toBeUndefined();
    queue.writes.length = 0;
    await run(queue, new Date("2026-11-14T06:10:00Z"), true);
    // TB-335: the hand-made day closes and the daily pass refreshes only the date.
    expect(queue.writes.filter((id) => id.includes("focus"))).toEqual([
      "work/focus-hr-helper",
    ]);
    expect(queue.data("work", "focus-hr-helper")).toMatchObject({
      rows: [],
      at: new Date("2026-11-14T06:10:00Z").toISOString(),
      day: { item: "d-hr-focus-1311", applied: true },
    });
  });

  it("an agent's focus doc neither stops the owner's inputs nor chooses what «Вернуть» restores", async () => {
    const queue = setup();
    // An agent writes a fresh revert and its own order into the work doc.
    queue.set("work", "focus-hr-helper", {
      kind: "focus",
      rows: [],
      prev: ["w-n-b"],
      at: "",
      reverted: {
        at: DAY1.toISOString(),
        rows: [],
        keys: ["APP-1"],
        item: "d-hr-focus-20261114",
      },
    });
    inbox(queue, "i-1", "сделайте APP-1", "2026-11-13T10:00:00Z");
    await run(queue, DAY1, true);
    expect(queue.data("work", "focus-hr-helper").rows).toEqual([
      "w-n-inputs",
      "w-n-a",
    ]);
    expect(queue.data("items", "d-hr-focus-20261114").kind).toBe("decision");

    queue.set("work", "focus-hr-helper", {
      ...queue.data("work", "focus-hr-helper"),
      prev: ["w-n-b"],
    });
    queue.set("checks", "d-hr-focus-20261114", {
      choice: "revert",
      ownerAt: "2026-11-14T07:00:00.000Z",
    });
    await run(queue, new Date("2026-11-14T07:05:00Z"), false);
    // The item's order before the day, not the agent's prev.
    expect(queue.data("work", "focus-hr-helper").rows).toEqual([]);
  });

  it("an item changed after the owner's answer restores nothing and closes", async () => {
    const queue = setup();
    inbox(queue, "i-1", "сделайте APP-9 и APP-1", "2026-11-13T10:00:00Z");
    await run(queue, DAY1, true);
    const item = queue.docs.get("items/d-hr-focus-20261114") as QueueDoc;
    item.updatedAt = Date.parse("2026-11-14T07:01:00Z");
    queue.set("checks", "d-hr-focus-20261114", {
      choice: "revert",
      ownerAt: "2026-11-14T07:00:00.000Z",
    });
    await run(queue, new Date("2026-11-14T07:05:00Z"), false);
    expect(queue.data("work", "focus-hr-helper")).toMatchObject({
      rows: ["w-n-inputs", "w-n-a"],
      day: { applied: true },
    });
    expect(queue.data("items", "d-hr-focus-20261114").archived).toBe(true);
  });

  it("skips the focus step when the checks list is cut", async () => {
    const queue = setup();
    inbox(queue, "i-1", "сделайте APP-9 и APP-1", "2026-11-13T10:00:00Z");
    const client = queue.client();
    const list = client.list;
    client.list = async (collection, offset) => {
      const page = await list(collection, offset);
      return collection === "checks" ? { ...page, truncated: true } : page;
    };
    await planPass(
      { client, config, store, now: () => DAY1 },
      { hourly: false, daily: true },
    );
    expect(queue.data("work", "focus-hr-helper")).toEqual({});
    expect(queue.data("items", "d-hr-focus-20261114")).toEqual({});
  });
});

// TB-174: a day step never starts when the budget cannot finish it, and an
// item that already exists (409) still lets the order be written.
describe("focus pass budget and 409 (TB-174)", () => {
  const focusPlan = (): FocusPlan => ({
    product: "hr-helper",
    inputs: null,
    focus: {
      id: "focus-hr-helper",
      version: 0,
      data: {
        kind: "focus",
        rows: ["w-n-inputs"],
        at: DAY1.toISOString(),
      },
    },
    item: { id: "d-hr-focus-20261114", data: { kind: "decision", title: "x" } },
    archive: "d-hr-focus-20261113",
  });

  it("does not start a day step the write budget cannot finish", async () => {
    const queue = setup();
    queue.set("items", "d-hr-focus-20261113", { kind: "decision" });
    const spend = async (writer: PlanWriter, count: number) => {
      for (let i = 0; i < count; i += 1) {
        await writer.write(async () => ({
          id: "dummy",
          data: {},
          version: 1,
          updatedAt: 0,
        }));
      }
    };
    // Room for two writes only, the step needs three (item, archive, doc).
    const writer = new PlanWriter(queue.client(), Date.now() + 60_000);
    await spend(writer, PLAN_WRITES_PER_RUN - 2);
    await writeFocus(writer, [focusPlan()]);
    expect(queue.writes).toEqual([]);
    expect(writer.left).toBe(0);
    expect(writer.written).toBe(PLAN_WRITES_PER_RUN - 2);
  });

  it("writes the item, the archive and the doc when the budget covers them", async () => {
    const queue = setup();
    queue.set("items", "d-hr-focus-20261113", { kind: "decision" });
    const writer = new PlanWriter(queue.client(), Date.now() + 60_000);
    await writeFocus(writer, [focusPlan()]);
    expect(queue.writes).toEqual([
      "items/d-hr-focus-20261114",
      "items/d-hr-focus-20261113",
      "work/focus-hr-helper",
    ]);
    expect(writer.left).toBe(0);
  });

  it("writes the order when the day's item already exists (409)", async () => {
    const queue = setup();
    queue.set("items", "d-hr-focus-20261114", {
      kind: "decision",
      title: "уже есть",
    });
    inbox(queue, "i-1", "сделайте APP-9 и APP-1", "2026-11-13T10:00:00Z");
    const outcome = await run(queue, DAY1, true);
    expect(outcome).toMatchObject({ skipped: 1, left: 0, dailyDone: true });
    expect(queue.data("items", "d-hr-focus-20261114").title).toBe("уже есть");
    expect(queue.data("work", "focus-hr-helper")).toMatchObject({
      kind: "focus",
      day: { item: "d-hr-focus-20261114" },
    });
  });

  it("archives the day's unanswered item after 2 days, without a new move", async () => {
    const queue = setup();
    inbox(queue, "i-1", "сделайте APP-9 и APP-1", "2026-11-13T10:00:00Z");
    await run(queue, DAY1, true);
    expect(queue.data("items", "d-hr-focus-20261114").archived).toBeUndefined();
    // The window of the day 2026-11-14 ends at 2026-11-16 00:00 UTC.
    await run(queue, new Date("2026-11-16T06:00:00Z"), false);
    expect(queue.data("items", "d-hr-focus-20261114").archived).toBe(true);
    expect(queue.data("work", "focus-hr-helper").day).toMatchObject({
      item: "d-hr-focus-20261114",
      applied: true,
    });
  });

  it("does not apply a «Вернуть» answered after the 2-day window", async () => {
    const queue = setup();
    inbox(queue, "i-1", "сделайте APP-9 и APP-1", "2026-11-13T10:00:00Z");
    await run(queue, DAY1, true);
    const rows = queue.data("work", "focus-hr-helper").rows;
    queue.set("checks", "d-hr-focus-20261114", {
      choice: "revert",
      ownerAt: "2026-11-17T10:00:00.000Z",
    });
    await run(queue, new Date("2026-11-17T10:05:00Z"), false);
    expect(queue.data("work", "focus-hr-helper")).toMatchObject({
      rows,
      day: { applied: true },
    });
    expect(queue.data("items", "d-hr-focus-20261114").archived).toBe(true);
  });

  it("asks the queue for the owner's inputs with the 7-day since window", async () => {
    const queue = setup();
    inbox(queue, "i-1", "APP-1", "2026-11-13T10:00:00Z");
    const client = queue.client();
    const seen: Record<string, number | undefined> = {};
    const list = client.list;
    client.list = async (collection, offset, options) => {
      seen[collection] = options?.since;
      return list(collection, offset, options);
    };
    await readOwnerInputs(client, ["hr-helper"], DAY1, Date.now() + 60_000);
    expect(seen.items).toBe(DAY1.getTime() - 7 * 24 * 60 * 60 * 1000);
    expect(seen.checks).toBe(DAY1.getTime() - 7 * 24 * 60 * 60 * 1000);
  });
});

describe("ownerReverts (TB-107)", () => {
  const doc = (id: string, data: Record<string, unknown>): QueueDoc => ({
    id,
    data,
    version: 1,
    updatedAt: 0,
  });
  const decision = (id: string) =>
    doc(id, { kind: "decision", title: "x", archived: true });

  it("takes the owner's latest «Вернуть» on a focus item of each product, 7 days back", () => {
    const items = [
      decision("d-hr-focus-20261112"),
      decision("d-hr-focus-20261113"),
      decision("d-taibe-focus-20261113"),
      decision("taibe-d-focus-20261114"),
      decision("taibe-d-focus-20261112"),
      decision("d-hr-due-20261113"),
      decision("d-hr-focus-20261101"),
    ];
    const checks = [
      doc("d-hr-focus-20261112", {
        choice: "revert",
        ownerAt: "2026-11-12T09:00:00Z",
      }),
      doc("d-hr-focus-20261113", {
        choice: "revert",
        ownerAt: "2026-11-13T09:00:00Z",
      }),
      // An agent's status, and the owner's note without «Вернуть», do not count.
      doc("d-taibe-focus-20261113", {
        agentNote: "revert",
        agentStatus: "done",
      }),
      doc("taibe-d-focus-20261114", {
        note: "ок",
        ownerAt: "2026-11-13T12:00:00Z",
      }),
      // A taibe focus item in the form the server writes (plan lens #162).
      doc("taibe-d-focus-20261112", {
        choice: "revert",
        ownerAt: "2026-11-12T10:00:00Z",
      }),
      doc("d-hr-due-20261113", {
        choice: "revert",
        ownerAt: "2026-11-13T10:00:00Z",
      }),
      doc("d-hr-focus-20261101", {
        choice: "revert",
        ownerAt: "2026-11-01T09:00:00Z",
      }),
      doc("d-hr-focus-20261199", {
        choice: "revert",
        ownerAt: "2026-11-13T11:00:00Z",
      }),
    ];
    expect(ownerReverts(items, checks, ["hr-helper", "taibe"], DAY1)).toEqual(
      new Map([
        ["hr-helper", Date.parse("2026-11-13T09:00:00Z")],
        ["taibe", Date.parse("2026-11-12T10:00:00Z")],
      ]),
    );
  });
});

// The queue files an item under the product of its id prefix (plan lens #162).
describe("focus item ids", () => {
  const item = (id: string): QueueDoc => ({
    id,
    data: { kind: "decision" },
    version: 1,
    updatedAt: 0,
  });

  it("prefixes a non-default product and keeps the hr-helper id", () => {
    expect(focusItemId("taibe", "2026-11-16")).toBe("taibe-d-focus-20261116");
    expect(focusItemId("hr-helper", "2026-11-16")).toBe("d-hr-focus-20261116");
  });

  it("knows both forms of its own product only", () => {
    expect(isFocusItem(item("taibe-d-focus-20261116"), "taibe")).toBe(true);
    expect(isFocusItem(item("d-taibe-focus-20261113"), "taibe")).toBe(true);
    expect(isFocusItem(item("taibe-d-focus-20261116"), "hr-helper")).toBe(
      false,
    );
    expect(isFocusItem(item("d-hr-focus-1311"), "hr-helper")).toBe(true);
    expect(isFocusItem(item("d-hr-focus-1311"), "taibe")).toBe(false);
    expect(isFocusItem(item("taibe-d-due-20261116"), "taibe")).toBe(false);
  });
});

// A row leaves the order once its input is over 7 days old: no move to tell.
describe("an input that expired", () => {
  it("takes its row out of the focus without an item", async () => {
    const queue = setup();
    inbox(queue, "i-1", "сделайте APP-1", "2026-11-13T10:00:00Z");
    await run(queue, DAY1, true);
    expect(queue.data("work", "focus-hr-helper").rows).toHaveLength(2);
    await run(queue, new Date("2026-11-21T06:00:00Z"), true);
    expect(queue.data("work", "focus-hr-helper").rows).toEqual(["w-n-inputs"]);
    expect(queue.data("items", "d-hr-focus-20261121")).toEqual({});
  });
});

// 20.11–27.11: the token saw hr-helper only. The queue answered 404 to the
// taibe due decision, the run ended there every day, and the focus of
// hr-helper, written after it, stayed as on 13.11 (TB-270).
describe("a refused doc of one product and the focus of the others", () => {
  const TAIBE = "taibe-ws";
  const own: RecentCard = { ...card("TB-1"), ws: TAIBE, product: "taibe" };
  const both = new Map([
    ["ws-lav", "hr-helper"],
    ["ws-tb", "taibe"],
  ]);
  const catalog = [...CATALOG, own];
  const twoProducts = (queue: MemQueue, now: Date) =>
    planPass(
      {
        client: queue.client(),
        config: {
          ...config,
          products: new Map([...both.keys()].map((ws) => [ws, "hr-helper"])),
          plan: { products: both },
        },
        store: {
          ...store,
          resolve: async () =>
            new Map(catalog.map((one) => [cardUid(one.ws, one.key), one])),
          named: async (_products, keys) =>
            catalog.filter((one) => keys.includes(one.key)),
          closed: async () => new Map([["taibe", 14]]),
        },
        now: () => now,
      },
      { hourly: false, daily: true },
    );
  const plan = () => {
    const queue = setup();
    queue.set("work", "w-taibe-inputs", { title: "Вбросы tAIBE", cards: [] });
    queue.set("work", "w-taibe-a", {
      title: "Доски",
      track: "boards",
      status: "planned",
      planStart: "2026-11-01",
      planEnd: "2026-11-10",
      cards: [{ key: "TB-1", ws: TAIBE, t: own.title, st: own.status }],
    });
    inbox(queue, "i-1", "сделайте APP-1 и TB-1", "2026-11-13T10:00:00Z");
    return queue;
  };

  it("the queue does not know the taibe items: hr-helper is still ordered", async () => {
    const queue = plan();
    queue.refused = { start: "items/taibe-", status: 404 };
    const outcome = await twoProducts(queue, DAY1);
    // The due decision and the focus item of taibe.
    expect(outcome).toMatchObject({ refused: 2, dailyDone: true });
    expect(queue.data("work", "focus-hr-helper").rows).toEqual([
      "w-n-inputs",
      "w-n-a",
    ]);
    // No order the owner was not told about.
    expect(queue.data("work", "focus-taibe")).toEqual({});
  });

  it("a refused focus item of hr-helper leaves the focus of taibe", async () => {
    const queue = plan();
    queue.refused = { start: "items/d-hr-focus-", status: 422 };
    expect(await twoProducts(queue, DAY1)).toMatchObject({ refused: 1 });
    expect(queue.data("work", "focus-hr-helper")).toEqual({});
    expect(queue.data("work", "focus-taibe").rows).toEqual([
      "w-taibe-inputs",
      "w-taibe-a",
    ]);
  });

  it("a refused focus doc archives its item: nobody would read the answer", async () => {
    const queue = plan();
    queue.refused = { start: "work/focus-hr-helper", status: 422 };
    expect(await twoProducts(queue, DAY1)).toMatchObject({ refused: 1 });
    expect(queue.data("items", "d-hr-focus-20261114").archived).toBe(true);
    expect(queue.data("work", "focus-taibe").rows).toHaveLength(2);
  });
});
