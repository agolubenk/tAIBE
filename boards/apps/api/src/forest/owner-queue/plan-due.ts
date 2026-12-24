import { type OpenCard, PACE_DAYS, type RowForecast } from "./plan-eta";
import type { PlanRow } from "./plan-types";
import { planDocId } from "./queue-config";

// F7.2: one owner decision per product about the rows that miss their term.
// The decision item (dueItemId) is the source of truth: what the owner
// read is what the answer applies — rows, the move dates (moveTo, checked by
// the queue server, TB-112 part 1) and the cut cards (due). The work doc (kind
// «due»: not a plan row, the page skips a doc without a title) only points to
// the open item and keeps the late rows for the next «ask again?» check.

export const DUE_CHOICES = ["keep", "move", "red"] as const;
export type DueChoice = (typeof DUE_CHOICES)[number];
export const isDueChoice = (value: unknown): value is DueChoice =>
  DUE_CHOICES.includes(value as DueChoice);

export type DueRow = {
  id: string;
  planEnd: string;
  eta: string;
  lag: number;
  // Keys of the open cards «держать срок» moves to the backlog row.
  cut: string[];
  // The backlog row they go to; none — the direction has no such row.
  to?: string;
};

export type DueState = {
  kind: "due";
  item: string;
  at: string;
  rows: DueRow[];
  applied: boolean;
  appliedAt?: string;
  choice?: DueChoice;
  note?: string;
  // The answer left some rows late: the next decision tells it.
  partial?: boolean;
};

// The state doc stays small (≤ 3 KB): the first rows by rank, 10 cut keys each.
const STATE_BYTES = 3000;
const STATE_ROWS = 12;
const CUT_MAX = 10;
// A lag that grew this much since the last decision asks again.
const LAG_STEP_DAYS = 2;

// hr-helper: work/due-hr-helper, d-hr-helper-due-<date>; another product:
// work/taibe-due, taibe-d-due-<date> (the queue reads the product from the
// id's prefix).
export const dueStateId = (product: string) =>
  planDocId(product, `due-${product}`, "due");
// Every decision item of the product starts so.
export const dueItemPrefix = (product: string) =>
  planDocId(product, `d-${product}-due-`, "d-due-");
export const dueItemId = (product: string, today: string) =>
  `${dueItemPrefix(product)}${today.replaceAll("-", "")}`;
export const DUE_SOURCE = "t-boards (TB-112)";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDueRow = (row: unknown): row is DueRow => {
  if (!row || typeof row !== "object") return false;
  const one = row as Record<string, unknown>;
  return (
    typeof one.id === "string" &&
    typeof one.planEnd === "string" &&
    typeof one.eta === "string" &&
    DATE.test(one.eta) &&
    typeof one.lag === "number" &&
    Array.isArray(one.cut) &&
    one.cut.every((key) => typeof key === "string") &&
    (one.to === undefined || typeof one.to === "string")
  );
};

// The rows of a decision item as the owner read them; null — not a decision
// of this product written by t-boards, or a broken one. The move date of a
// row is moveTo[id] (the queue server caps planEnd by it), not due[].eta.
export function readItemDue(
  item: { id: string; data: Record<string, unknown> } | null,
  product: string,
): DueRow[] | null {
  if (!item || !item.id.startsWith(dueItemPrefix(product))) return null;
  const { data } = item;
  if (data.kind !== "decision" || data.source !== DUE_SOURCE) return null;
  const due = Array.isArray(data.due) ? data.due.filter(isDueRow) : [];
  const moveTo =
    data.moveTo && typeof data.moveTo === "object"
      ? (data.moveTo as Record<string, unknown>)
      : {};
  const rows = Array.isArray(data.rows) ? data.rows : [];
  return due.flatMap((row) => {
    const to = moveTo[row.id];
    return rows.includes(row.id) && typeof to === "string" && DATE.test(to)
      ? [{ ...row, eta: to }]
      : [];
  });
}

export function readState(data: Record<string, unknown> | undefined) {
  if (!data || data.kind !== "due" || typeof data.item !== "string") {
    return null;
  }
  if (!Array.isArray(data.rows)) return null;
  return data as DueState;
}

// The board's law (eval/tools/queue_focus.py focus): bugs before tasks, then
// by priority. The tail is the other end; a card in work is never cut.
const RANK: Record<string, number> = {
  urgent: 0,
  critical: 0,
  p0: 0,
  high: 1,
  p1: 1,
  medium: 2,
  p2: 2,
  low: 3,
  p3: 3,
};
const rankOf = (card: { level: string }) => RANK[card.level.toLowerCase()] ?? 4;

// The board's law as a sort: the next card first.
export const byLaw = (
  a: { bug: boolean; level: string; key: string },
  b: { bug: boolean; level: string; key: string },
) =>
  Number(b.bug) - Number(a.bug) ||
  rankOf(a) - rankOf(b) ||
  a.key.localeCompare(b.key);

export function cutList(open: OpenCard[], lag: number, perDay: number) {
  const tail = open.filter((card) => !card.active).sort((a, b) => byLaw(b, a));
  return tail.slice(0, Math.ceil(lag * perDay)).map((card) => card.key);
}

const BACKLOG_TITLE = /бэклог|без срока/i;
const isBacklog = (row: PlanRow) =>
  row.id.endsWith("-backlog") ||
  (typeof row.data.title === "string" && BACKLOG_TITLE.test(row.data.title));

// The open backlog row of the row's direction: by the id (…-backlog) or, as
// HR names it, by the title («задачи — без срока», TB-269). rows are of one
// product: a card never goes into another product's plan. A late row takes no
// tail of another one. named — the row the owner read: that one or none, never
// a row the item did not name.
export function backlogRow(
  row: PlanRow,
  rows: Iterable<PlanRow>,
  late: ReadonlySet<string>,
  named?: string,
): PlanRow | null {
  const track = row.data.track;
  if (typeof track !== "string") return null;
  const rank = (one: PlanRow) => (one.id.endsWith("-backlog") ? 0 : 1);
  return (
    [...rows]
      .filter(
        (other) =>
          other.id !== row.id &&
          (named === undefined || other.id === named) &&
          !late.has(other.id) &&
          other.data.track === track &&
          other.data.status !== "done" &&
          isBacklog(other),
      )
      .sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id))[0] ?? null
  );
}

// The late rows with the backlog row of each; plan — the rows of the product.
<<<<<<< HEAD
export function withBacklogs(late: DueRow[], plan: PlanRow[]): DueRow[] {
  const ids = new Set(late.map((row) => row.id));
=======
export function withBacklogs(
  late: DueRow[],
  plan: PlanRow[],
  allLate?: ReadonlySet<string>,
): DueRow[] {
  const ids = allLate ?? new Set(late.map((row) => row.id));
>>>>>>> origin/board-agents
  return late.map((due) => {
    const row = plan.find((one) => one.id === due.id);
    const to = row ? backlogRow(row, plan, ids)?.id : undefined;
    return to ? { ...due, to } : due;
  });
}

// The at-risk rows as the state keeps them: late and with work left.
export function dueRows(rows: RowForecast[], perDay: number): DueRow[] {
  const late = rows
    .filter((row) => row.lag > 0 && row.open.length > 0)
    .slice(0, STATE_ROWS)
    .map((row) => ({
      id: row.id,
      planEnd: row.planEnd,
      eta: row.eta,
      lag: row.lag,
      cut: cutList(row.open, row.lag, perDay).slice(0, CUT_MAX),
    }));
  while (late.length > 1 && JSON.stringify(late).length > STATE_BYTES) {
    late.pop();
  }
  return late;
}

// A new decision only when the late rows changed or a lag grew by 2 days:
// silence keeps the last one, and «оставить красными» is not asked again.
export function needsDecision(prev: DueState | null, late: DueRow[]) {
  if (late.length === 0) return false;
  if (!prev) return true;
  const before = new Map(prev.rows.map((row) => [row.id, row]));
  if (before.size !== late.length) return true;
  return late.some((row) => {
    const old = before.get(row.id);
    return !old || row.lag - old.lag >= LAG_STEP_DAYS;
  });
}

const day = (date: string) => `${date.slice(8, 10)}.${date.slice(5, 7)}`;

// «Держать срок» helps a row only with cards to cut and a row to take them.
const canKeep = (row: DueRow) => row.cut.length > 0 && row.to !== undefined;

const BACKLOG_TITLE_MAX = 60;
const clip = (title: string) =>
  title.length > BACKLOG_TITLE_MAX
    ? `${title.slice(0, BACKLOG_TITLE_MAX - 1)}…`
    : title;

// The backlog row is named: found by its title, it may be a wrong guess, and
// the owner's yes covers only what the item says.
function keepText(row: DueRow, titles: ReadonlyMap<string, string>) {
  if (row.cut.length === 0) return "держать срок нечем — всё в работе";
  if (!row.to) return "держать срок нечем — в направлении нет строки бэклога";
  return `держать срок — в «${clip(titles.get(row.to) ?? row.to)}»: ${row.cut.join(", ")}`;
}

// The first option is the recommended one: «держать срок» only when it helps
// every row, and it is not offered when it helps none (TB-269).
function dueOptions(late: DueRow[]) {
  const kept = late.filter(canKeep).length;
  const keep = { id: "keep", label: "Держать срок — хвосты строк в бэклог" };
  const move = { id: "move", label: "Перенести сроки на прогноз" };
  const red = { id: "red", label: "Оставить красными" };
  const hint = "рекомендую";
  if (kept === late.length) return [{ ...keep, hint }, move, red];
  if (kept === 0) return [{ ...move, hint }, red];
  return [
    { ...move, hint },
    { ...keep, hint: `поможет строкам: ${kept} из ${late.length}` },
    red,
  ];
}

export function dueItemData(input: {
  product: string;
  closed: number;
  perDay: number;
  late: DueRow[];
  titles: ReadonlyMap<string, string>;
  today: string;
  // What the previous answer left undone.
  before?: string;
}): Record<string, unknown> {
  const { late } = input;
  const options = dueOptions(late);
  const keepHelp = options.some((option) => option.id === "keep")
    ? "«Держать срок» — хвосты строк уходят в строку бэклога того же направления, она названа у каждой строки. "
    : "";
  const lines = late.map((row) => {
    return `- ${input.titles.get(row.id) ?? row.id} — срок ${day(row.planEnd)}, прогноз ${day(row.eta)}, опаздывает на ${row.lag} дн.; ${keepText(row, input.titles)}`;
  });
  return {
    kind: "decision",
    title: `Сроки ${input.product}: ${late.length} строк не успевают по текущему темпу`,
    body: [
      ...(input.before
        ? [`Прошлый ответ применён не полностью. ${input.before}`]
        : []),
      `Темп: ${input.perDay.toFixed(1)} карточки в день — закрыто ${input.closed} за ${PACE_DAYS} дней. Строки идут по порядку фокуса, каждая после предыдущих.`,
      lines.join("\n"),
      `${keepHelp}«Перенести» — срок строки станет датой прогноза. «Оставить красными» — ничего не меняется. Молчание — ничего не меняется; новый вопрос — если изменятся строки или отставание либо ответ применится не полностью. Статус этого пункта ведёт только t-boards.`,
    ].join("\n\n"),
    rows: late.map((row) => row.id),
    // «Перенести»: the date of each row the body names; the queue server lets
    // planEnd move up to it only (TB-112 part 1).
    moveTo: Object.fromEntries(late.map((row) => [row.id, row.eta])),
    // «Держать срок»: the cut cards the body names; the answer moves these.
    due: late,
<<<<<<< HEAD
=======
    // Each row's backlog is named or absent: applying never discovers a new one.
    toNamed: true,
>>>>>>> origin/board-agents
    options,
    added: input.today,
    source: DUE_SOURCE,
  };
}
