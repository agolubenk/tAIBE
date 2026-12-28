import {
  backlogRow,
  type DueChoice,
  type DueRow,
  dueStateId,
  isDueChoice,
  readItemDue,
  readState,
} from "./plan-due";
import { cardRef, cardUid, type PlanRow, rowProduct } from "./plan-types";
import type { PlanWriter } from "./plan-writer";
import { type QueueDoc, QueueRejected } from "./queue-client";

// The queue refuses a longer text with 422: agentNote of a check (checkSchema)
// and note of a work doc (workSchema).
const AGENT_NOTE_MAX = 2000;
const WORK_NOTE_MAX = 600;
// In a note about many rows: one long title or reason hides no other row.
const TITLE_MAX = 80;
const REASON_MAX = 200;
const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

// The queue's own words: the client puts the request before them, with the
// row's id, so every row would have its own reason (release lens on #682, N1).
const ownWords = (reason: string) =>
  reason.replace(/^owner queue \S+ \S+: HTTP \d+\s+(?=\S)/, "");

// A refusal names the row's own term (its planEnd): rows refused by the same
// rule would each get a reason of their own, and a long note would hide some
// of them (release lens on #684).
const rowReason = (reason: string, data: Record<string, unknown>) => {
  const words = ownWords(reason);
  const planEnd =
    typeof data.planEnd === "string" ? data.planEnd.slice(0, 10) : "";
  return clip(
    planEnd ? words.split(planEnd).join("срок строки") : words,
    REASON_MAX,
  );
};

export type RowPatch = {
  id: string;
  version: number;
  patch: Record<string, unknown>;
};

// What one answer works on: the rows the owner read in the decision item and
// the plan rows of that product only. written — the rows this answer has
// written so far (a refusal midway tells the owner which).
type Answer = {
  item: QueueDoc;
  due: DueRow[];
  rows: PlanRow[];
  products: string[];
  product: string;
  written: string[];
};

const uidOf = (entry: unknown) => {
  const ref = cardRef(entry);
  return ref ? cardUid(ref.ws, ref.key) : null;
};
const cardsOf = (row: PlanRow): unknown[] =>
  Array.isArray(row.data.cards) ? row.data.cards : [];

function ownRows(answer: Answer) {
  return new Map(
    answer.rows
      .filter((row) => rowProduct(row.id, answer.products) === answer.product)
      .map((row) => [row.id, row]),
  );
}

// «Держать срок»: the cut cards of the item go to the backlog row. The backlog
// rows are written first; a row loses its cards only after all of them.
export function keepWrites(answer: Answer) {
  const own = ownRows(answer);
  const backlogs = new Map<string, unknown[]>();
  const shrunk: RowPatch[] = [];
  const missing = new Set<string>();
  // Late rows with nothing to cut: «держать срок» changes nothing in them.
  const stuck: string[] = [];
  const late = new Set(answer.due.map((due) => due.id));
  let moved = 0;
  for (const due of answer.due) {
    const row = own.get(due.id);
    if (!row) continue;
    if (due.cut.length === 0) stuck.push(due.id);
    const cut = new Set(due.cut.map((key) => key.toUpperCase()));
    const moving = cardsOf(row).filter((entry) => {
      const ref = cardRef(entry);
      return ref !== null && cut.has(ref.key.toUpperCase());
    });
    if (moving.length === 0) continue;
    // The row the owner read in the item, only while it is still open. A row
    // without `to` names no backlog row: a row that appeared after the
    // question waits for the next one (old items had no `to` either).
    const backlog = backlogRow(row, own.values(), late, due.to ?? "");
    if (!backlog) {
      missing.add(String(row.data.track ?? "—"));
      continue;
    }
    const cards = backlogs.get(backlog.id) ?? [...cardsOf(backlog)];
    const have = new Set(cards.map(uidOf));
    for (const entry of moving) {
      if (!have.has(uidOf(entry))) cards.push(entry);
      have.add(uidOf(entry));
    }
    backlogs.set(backlog.id, cards);
    moved += moving.length;
    shrunk.push({
      id: row.id,
      version: row.version,
      patch: { cards: cardsOf(row).filter((entry) => !moving.includes(entry)) },
    });
  }
  const grown = [...backlogs].flatMap(([id, cards]) => {
    const row = own.get(id) as PlanRow;
    return JSON.stringify(cards) === JSON.stringify(cardsOf(row))
      ? []
      : [{ id, version: row.version, patch: { cards } }];
  });
  return { grown, shrunk, moved, missing: [...missing], stuck };
}

// «Перенести»: planEnd = the item's moveTo date of the row, under the item's
// ref (the queue server checks both). A row already moved by this ref, or to
// that date, is done (a rerun after a partial apply).
export function moveWrites(answer: Answer) {
  const own = ownRows(answer);
  const writes: RowPatch[] = [];
  // Rows of the decision that are not in the plan any more.
  const gone: string[] = [];
  let done = 0;
  for (const due of answer.due) {
    const row = own.get(due.id);
    if (!row) {
      gone.push(due.id);
      continue;
    }
    const planEnd =
      typeof row.data.planEnd === "string" ? row.data.planEnd.slice(0, 10) : "";
    const refs = Array.isArray(row.data.dueRefs) ? row.data.dueRefs : [];
    if (refs.includes(answer.item.id) || (planEnd && planEnd >= due.eta)) {
      done += 1;
      continue;
    }
    writes.push({
      id: row.id,
      version: row.version,
      patch: { planEnd: due.eta, dueRef: answer.item.id },
    });
  }
  return { writes, done, gone };
}

// A missing or archived item needs no write.
export async function archiveItem(writer: PlanWriter, id: string) {
  const item = await writer.client.get("items", id);
  if (!item || item.data.archived === true) return true;
  const result = await writer.patch(
    "items",
    id,
    { archived: true },
    item.version,
  );
  return typeof result !== "string";
}

const rowTitle = (rows: PlanRow[], id: string) => {
  const title = rows.find((row) => row.id === id)?.data.title;
  return typeof title === "string" ? `«${clip(title, TITLE_MAX)}»` : id;
};
const titleOf = (answer: Answer, id: string) => rowTitle(answer.rows, id);

// Which rule of the first move the queue follows. A queue before TB-112 part 1
// knows no dueRef and takes the first move of a row only with basePlanEnd = its
// former planEnd (TB-315: 7 rows of 12 stayed); a newer one sets basePlanEnd
// itself and refuses a sent one. Unknown until a row without basePlanEnd tells.
type MoveRule = { base?: boolean };
type MoveResult = "moved" | "race" | "left" | { refused: string };

// One row. A 409 is either a race (the row changed: the next run tries again)
// or a refusal of the move itself (the row did not change); a 422 is a refusal.
async function moveRow(
  writer: PlanWriter,
  write: RowPatch,
  data: Record<string, unknown>,
  rule: MoveRule,
): Promise<MoveResult> {
  const first = data.basePlanEnd === undefined && data.planEnd !== undefined;
  const forms = !first
    ? [false]
    : rule.base === undefined
      ? [false, true]
      : [rule.base];
  let reason = "";
  for (const base of forms) {
    const patch = base
      ? { ...write.patch, basePlanEnd: data.planEnd }
      : write.patch;
    const result = await writer.unlessRefused(`move ${write.id}`, () =>
      writer.patch("work", write.id, patch, write.version),
    );
    if (result === "left") return "left";
    if (result === "refused") return { refused: writer.reason };
    if (result !== "skipped") {
      if (first) rule.base = base;
      return "moved";
    }
    reason = writer.reason;
    const row = await writer.client.get("work", write.id);
    if (row?.version !== write.version) return "race";
  }
  // Neither form: the refusal is not about basePlanEnd, one try per row now.
  if (forms.length > 1) rule.base = false;
  return { refused: reason };
}

// «Перенести»: a row the queue refuses does not stop the others; the owner
// reads which rows kept their term and why.
async function applyMove(writer: PlanWriter, answer: Answer) {
  const { writes, done, gone } = moveWrites(answer);
  const own = ownRows(answer);
  // Reason → the rows refused for it.
  const refused = new Map<string, string[]>();
  const rule: MoveRule = {};
  let moved = done;
  let complete = true;
  for (const write of writes) {
    const data = own.get(write.id)?.data ?? {};
    const result = await moveRow(writer, write, data, rule);
    if (result === "left") return { complete: false, partial: false, note: "" };
    if (result === "race") {
      complete = false;
    } else if (result === "moved") {
      answer.written.push(write.id);
      moved += 1;
    } else {
      const reason = rowReason(result.refused, data);
      const titles = refused.get(reason) ?? [];
      refused.set(reason, [...titles, titleOf(answer, write.id)]);
      console.warn(
        `owner-queue due: ${answer.item.id} row ${write.id} not moved: ${result.refused}`,
      );
    }
  }
  const note = [
    `Перенесено строк: ${moved}.`,
    ...[...refused].map(
      ([reason, titles]) =>
        `Очередь не приняла перенос: ${titles.join(", ")} — срок остался прежним. Причина: ${reason}`,
    ),
    gone.length > 0 ? `Уже нет в плане строк: ${gone.join(", ")}.` : "",
  ];
  return {
    complete,
    partial: refused.size > 0,
    note: note.filter(Boolean).join(" "),
  };
}

// The backlog rows first: any failure stops the answer before a row loses a
// card; the next run tries again.
async function applyKeep(writer: PlanWriter, answer: Answer) {
  const { grown, shrunk, moved, missing, stuck } = keepWrites(answer);
  for (const write of [...grown, ...shrunk]) {
    const result = await writer.patch(
      "work",
      write.id,
      write.patch,
      write.version,
    );
    if (typeof result === "string")
      return { complete: false, partial: false, note: "" };
    answer.written.push(write.id);
  }
  const note = [
    `В строки бэклога ушло карточек: ${moved}.`,
    missing.length > 0
      ? `Нет строки бэклога в направлении ${missing.join(", ")} — хвосты остались в строках.`
      : "",
    stuck.length > 0
      ? `Убрать нечего, всё в работе: ${stuck.map((id) => titleOf(answer, id)).join(", ")} — строки остались просроченными.`
      : "",
  ];
  return {
    complete: true,
    partial: missing.length > 0 || stuck.length > 0,
    note: note.filter(Boolean).join(" "),
  };
}

// The state doc closes: applied, with what the owner should know.
async function closeState(
  writer: PlanWriter,
  doc: QueueDoc,
  extra: Record<string, unknown>,
  now: Date,
) {
  const result = await writer.write(() =>
    writer.client.put(
      "work",
      doc.id,
      { ...doc.data, applied: true, appliedAt: now.toISOString(), ...extra },
      doc.version,
    ),
  );
  return typeof result !== "string";
}

async function applyOne(
  writer: PlanWriter,
  doc: QueueDoc,
  answer: Answer,
  choice: DueChoice,
  now: Date,
) {
  const done =
    choice === "move"
      ? await applyMove(writer, answer)
      : choice === "keep"
        ? await applyKeep(writer, answer)
        : { complete: true, partial: false, note: "" };
  if (!done.complete) return false;
  // The owner reads the outcome on the decision itself, not in a service doc.
  if (done.note) {
    const noted = await writer.patch("checks", answer.item.id, {
      agentStatus: "done",
      agentNote: clip(done.note, AGENT_NOTE_MAX),
    });
    if (typeof noted === "string") return false;
  }
  // The item is archived only after the moves: the queue server lets a move
  // through while the item is unchanged since the answer (TB-112 part 1).
  if (!(await archiveItem(writer, answer.item.id))) return false;
  return closeState(
    writer,
    doc,
    {
      choice,
      ...(done.note ? { note: clip(done.note, WORK_NOTE_MAX) } : {}),
      // Some rows stay late: rows: [] makes the next daily run ask again, and
      // the new decision starts with this note (TB-269).
      ...(done.partial ? { rows: [], partial: true } : {}),
    },
    now,
  );
}

// What a refused answer left behind: the rows it wrote before the refusal.
type Refusal = { itemId: string; written: string[]; rows: PlanRow[] };

// The queue refused a write of this answer (400/422: schema, size). A retry
// gets the same refusal every 5 minutes, so the answer closes unapplied, as an
// applied one does: the note on the decision says which rows changed before
// the refusal, the item is archived (a second answer there would be lost) and
// rows: [] makes the next daily run ask again from the actual plan.
async function refuseAnswer(
  writer: PlanWriter,
  doc: QueueDoc,
  refusal: Refusal,
  reason: string,
  now: Date,
) {
  const { itemId, written, rows } = refusal;
  console.warn(`owner-queue due: ${itemId} not applied: ${reason}`);
  const changed =
    written.length > 0
      ? `До отказа уже изменены строки: ${[...new Set(written)].map((id) => rowTitle(rows, id)).join(", ")}; остальные — нет.`
      : "Срок и строки не менялись.";
  const note = `Ответ не применён: очередь отказала в записи (${reason}). ${changed} Ежедневный проход спросит заново, если строки всё ещё не успевают к сроку.`;
  // A second refusal skips its own step, not the others.
  await writer.unlessRefused(`due ${itemId} note`, async () => {
    if (await writer.client.get("checks", itemId)) {
      await writer.patch("checks", itemId, {
        agentStatus: "done",
        agentNote: clip(note, AGENT_NOTE_MAX),
      });
    }
  });
  await writer.unlessRefused(`due ${itemId} archive`, () =>
    archiveItem(writer, itemId),
  );
  await writer.unlessRefused(`due ${itemId} state`, () =>
    closeState(writer, doc, { rows: [], note: clip(note, WORK_NOTE_MAX) }, now),
  );
}

// The answer counts for the text the owner read: the item is unchanged since
// the owner's answer (ownerAt is set by the queue server).
export function answeredAfter(check: QueueDoc, item: QueueDoc) {
  const at =
    typeof check.data.ownerAt === "string"
      ? Date.parse(check.data.ownerAt)
      : Number.NaN;
  return Number.isFinite(at) && item.updatedAt <= at;
}

// Every run: an answered decision is applied, then archived and marked
// applied in its state doc. Everything the answer does comes from the item
// the owner read, never from the state doc: the state only points to it.
// A state that points to an archived item (applied already, or replaced by a
// newer decision), to a missing one or to an item that is not a t-boards
// decision of this product applies nothing and closes. Returns whether a
// work doc changed (the run reads the list again) and the products whose
// decision is still open: null — unanswered, a choice — answered, not
// applied yet.
type AnswerInput = {
  docs: QueueDoc[];
  rows: PlanRow[];
  products: string[];
  now: Date;
};

// One product's open decision. Returns what stays open: null — unanswered,
// a choice — answered, not applied yet; undefined — nothing open.
async function applyProduct(
  writer: PlanWriter,
  input: AnswerInput,
  product: string,
  doc: QueueDoc,
  itemId: string,
  written: string[],
): Promise<DueChoice | null | undefined> {
  const item = await writer.client.get("items", itemId);
  const due = readItemDue(item, product);
  if (!item || !due || item.data.archived === true) {
    await closeState(
      writer,
      doc,
      { note: `решение ${itemId} в архиве или не найдено — не применяю` },
      input.now,
    );
    return undefined;
  }
  const check = await writer.client.get("checks", item.id);
  const choice = check?.data.choice;
  if (!check || !isDueChoice(choice)) return null;
  if (!answeredAfter(check, item)) {
    // The item changed after the answer: the owner did not see this text.
    // Nothing moves; rows: [] makes the next daily run ask again.
    if (await archiveItem(writer, item.id)) {
      await closeState(
        writer,
        doc,
        { rows: [], note: "решение изменено после ответа — спрошу заново" },
        input.now,
      );
    }
    return undefined;
  }
  const answer = {
    item,
    due,
    rows: input.rows,
    products: input.products,
    product,
    written,
  };
  return (await applyOne(writer, doc, answer, choice, input.now))
    ? undefined
    : choice;
}

export async function applyAnswers(writer: PlanWriter, input: AnswerInput) {
  const open = new Map<string, DueChoice | null>();
  const before = writer.written;
  for (const product of input.products) {
    const doc = input.docs.find((one) => one.id === dueStateId(product));
    const state = readState(doc?.data);
    if (!doc || !state || state.applied) continue;
    // A refused write stops this answer only: the rest of the run (other
    // products, F4, the daily part) goes on.
    const written: string[] = [];
    try {
      const left = await applyProduct(
        writer,
        input,
        product,
        doc,
        state.item,
        written,
      );
      if (left !== undefined) open.set(product, left);
    } catch (error) {
      if (!(error instanceof QueueRejected)) throw error;
      writer.refused += 1;
      const refusal = { itemId: state.item, written, rows: input.rows };
      await refuseAnswer(writer, doc, refusal, error.message, input.now);
    }
  }
  return { changed: writer.written > before, open };
}
