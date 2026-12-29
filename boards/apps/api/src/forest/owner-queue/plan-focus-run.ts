import { answeredAfter, archiveItem } from "./plan-due-apply";
import {
  type FocusPlan,
  focusDocId,
  focusPlan,
  readFocus,
  revertedDoc,
} from "./plan-focus";
import { isFocusItem, readItemFocus } from "./plan-focus-item";
import {
  INPUT_MS,
  type Named,
  namedIn,
  ownerTexts,
  sharedKeys,
} from "./plan-inputs";
import type { RowWrite } from "./plan-rows";
import {
  type BoardCard,
  type PlanRow,
  type RecentCard,
  rowProduct,
} from "./plan-types";
import type { PlanWriter } from "./plan-writer";
import {
  listAll,
  type QueueClient,
  type QueueDoc,
  QueueRejected,
} from "./queue-client";

// TB-174: the owner has two days to answer the day's focus item. A later
// «Вернуть» restores nothing, and an item left unanswered is archived even
// when no new move came.
export const FOCUS_WINDOW_DAYS = 2;
export const FOCUS_WINDOW_MS = FOCUS_WINDOW_DAYS * 24 * 60 * 60 * 1000;
export function focusWindowEnd(date: string) {
  const start = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(start) ? start + FOCUS_WINDOW_MS : Number.NaN;
}

// What one product's open day decides: null — the owner has not answered
// (nothing to do yet) and the window is open; a revert — the item to restore
// from (offered null: nothing to restore, the day only closes).
async function dayAnswer(
  writer: PlanWriter,
  day: { item: string; date: string },
  product: string,
  now: Date,
) {
  const item = await writer.client.get("items", day.item);
  const archived = item?.data.archived === true;
  const offered = archived ? null : readItemFocus(item, product);
  if (!item || !offered) return { item: null, offered: null };
  const check = await writer.client.get("checks", item.id);
  const end = focusWindowEnd(day.date);
  const closed = Number.isFinite(end) && now.getTime() > end;
  if (check?.data.choice !== "revert")
    return closed ? { item, offered: null } : null;
  const answeredAt =
    typeof check.data.ownerAt === "string"
      ? Date.parse(check.data.ownerAt)
      : Number.NaN;
  // A late revert is not applied: the day only closes.
  if (Number.isFinite(end) && Number.isFinite(answeredAt) && answeredAt > end) {
    return { item, offered: null };
  }
  // The item changed after the answer: the owner did not see this order.
  return { item, offered: answeredAfter(check, item) ? offered : null };
}

// TB-107, every run: the owner's «Вернуть» on the day's focus item is applied
// once, then the item is archived. Everything it restores comes from the item
// the owner answered, never from the doc: the doc only points to the item. A
// doc that points to a missing or archived item, or to one that is not a
// focus item of this server (the 13.11 one filed by hand), restores nothing
// and only closes the day. Returns whether a doc changed.
export async function applyReverts(
  writer: PlanWriter,
  docs: QueueDoc[],
  rows: PlanRow[],
  products: string[],
  now: Date,
) {
  const before = writer.written;
  for (const product of products) {
    const doc = docs.find((one) => one.id === focusDocId(product));
    const focus = readFocus(doc?.data);
    const day = focus?.day;
    if (!doc || !focus || !day || day.applied) continue;
    const answer = await dayAnswer(writer, day, product, now);
    if (!answer) continue;
    const own = new Set(
      rows
        .filter((row) => rowProduct(row.id, products) === product)
        .map((row) => row.id),
    );
    const put = await writer.unlessRefused(`revert ${doc.id}`, () =>
      writer.write(() =>
        writer.client.put(
          "work",
          doc.id,
          revertedDoc(focus, day, answer.offered, own),
          doc.version,
        ),
      ),
    );
    if (answer.item && typeof put === "object") {
      await archiveItem(writer, answer.item.id);
    }
  }
  return writer.written > before;
}

// When the owner last pressed «Вернуть» on a focus item of each product, in
// the last 7 days (ms). Only the owner's answer sets choice and ownerAt (the
// queue server), so an agent can neither start nor move this window; the item
// is archived after the revert and still counts. An answer on an item changed
// after it restores nothing but still stops the older inputs: fewer moves,
// never more.
export function ownerReverts(
  items: QueueDoc[],
  checks: QueueDoc[],
  products: string[],
  now: Date,
): Map<string, number> {
  const since = now.getTime() - INPUT_MS;
  const itemOf = new Map(items.map((item) => [item.id, item]));
  const reverts = new Map<string, number>();
  for (const check of checks) {
    if (check.data.choice !== "revert") continue;
    const at =
      typeof check.data.ownerAt === "string"
        ? Date.parse(check.data.ownerAt)
        : Number.NaN;
    if (!Number.isFinite(at) || at < since) continue;
    const item = itemOf.get(check.id);
    const product = products.find((one) => isFocusItem(item, one));
    if (product) reverts.set(product, Math.max(reverts.get(product) ?? at, at));
  }
  return reverts;
}

// Read once a day: items and checks are the largest collections of the
// queue. truncated — a list was cut: an owner's revert may be missing.
export async function readOwnerInputs(
  client: QueueClient,
  products: string[],
  now: Date,
  deadline: number,
) {
  const since = now.getTime() - INPUT_MS;
  const [items, checks] = await Promise.all([
    listAll(client, "items", deadline, { since }),
    listAll(client, "checks", deadline, { since }),
  ]);
  return {
    named: namedIn(ownerTexts(items.docs, checks.docs, products, now)),
    reverts: ownerReverts(items.docs, checks.docs, products, now),
    truncated: items.truncated || checks.truncated,
  };
}

// Every product's daily step; a product without its inputs row is logged.
export function focusPlans(input: {
  docs: QueueDoc[];
  rows: PlanRow[];
  board: ReadonlyMap<string, BoardCard>;
  cards: RecentCard[];
  named: Named;
  reverts: ReadonlyMap<string, number>;
  products: string[];
  url: string;
  today: string;
  now: Date;
}): FocusPlan[] {
  const plans: FocusPlan[] = [];
  const missing: string[] = [];
  // A shared key named only where no product is said (the inbox) moves no
  // card: the owner names it on the product's item.
  const unsaid = [...sharedKeys(input.cards)].filter(
    (key) =>
      input.named.keys.has(key) &&
      ![...input.named.byProduct.values()].some((keys) => keys.has(key)),
  );
  if (unsaid.length > 0) {
    console.warn(
      `owner-queue plan focus: ${unsaid.join(", ")} is on cards of 2+ products and named without a product; skipped`,
    );
  }
  for (const product of input.products) {
    const plan = focusPlan({
      ...input,
      product,
      revertAt: input.reverts.get(product),
      focusDoc: input.docs.find((doc) => doc.id === focusDocId(product)),
    });
    if ("missing" in plan) missing.push(plan.missing);
    else plans.push(plan);
  }
  if (missing.length > 0) {
    console.warn(
      `owner-queue plan rows: no row ${missing.join(", ")}; the owner's inputs are not planned`,
    );
  }
  return plans;
}

// The inputs row's cards join the row's write of this run: one write per row.
export function withInputs(
  writes: RowWrite[],
  rows: PlanRow[],
  plans: FocusPlan[],
) {
  const byId = new Map(writes.map((write) => [write.id, write]));
  const versions = new Map(rows.map((row) => [row.id, row.version]));
  for (const { inputs } of plans) {
    if (!inputs) continue;
    const write = byId.get(inputs.id);
    if (write) write.patch.cards = inputs.cards;
    else {
      byId.set(inputs.id, {
        id: inputs.id,
        version: versions.get(inputs.id) ?? 0,
        patch: { cards: inputs.cards },
        rank: 3,
      });
    }
  }
  return [...byId.values()].sort((a, b) => a.rank - b.rank);
}

// A changed order: the day's item first (409 — it exists: the day was run
// already), then the last unanswered one archived, then the focus doc. A row
// that only left the order has no item: the doc alone is written.
async function writeProductFocus(writer: PlanWriter, plan: FocusPlan) {
  const { item, focus, archive } = plan;
  if (!focus) return;
  // A step that stops halfway leaves an item without the order it describes:
  // start it only when the budget covers the item, the archive and the doc.
  const need = (item ? 1 : 0) + (archive ? 1 : 0) + 1;
  if (writer.room() < need) return;
  if (item) {
    const put = await writer.unlessRefused(`focus item ${item.id}`, () =>
      writer.write(() => writer.client.put("items", item.id, item.data, 0)),
    );
    // A budgeted item is not there: the next run plans the day again. A
    // refused one leaves no order pointing to it, and its open decision is
    // archived so the owner does not answer into nothing.
    if (put === "left") return;
    if (put === "refused") {
      // The same refusal may hide the item itself (a product the token does
      // not see): there is nothing to archive then.
      await archiveItem(writer, item.id).catch((error) => {
        if (!(error instanceof QueueRejected)) throw error;
      });
      return;
    }
  }
  if (archive) await archiveItem(writer, archive);
  const written = await writer.unlessRefused(`focus ${focus.id}`, () =>
    writer.write(() =>
      writer.client.put("work", focus.id, focus.data, focus.version),
    ),
  );
  // The decision is open but no document points to it: the owner's answer
  // would never be applied, so it is archived as writeDecision does.
  if (item && written === "refused") await archiveItem(writer, item.id);
}

// A product whose focus item the queue refuses keeps its order: the owner was
// not told about the new one. The other products go on (TB-270).
export async function writeFocus(writer: PlanWriter, plans: FocusPlan[]) {
  for (const plan of plans) {
    await writer.unlessRefused(`focus of ${plan.product}`, () =>
      writeProductFocus(writer, plan),
    );
  }
}
