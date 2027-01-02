import { describe, expect, it } from "vite-plus/test";
import {
  backlogRow,
  cutList,
  type DueRow,
  type DueState,
  dueItemData,
  dueItemId,
  dueRows,
  dueStateId,
  needsDecision,
  readItemDue,
  withBacklogs,
} from "./plan-due";
import type { OpenCard, RowForecast } from "./plan-eta";

const card = (key: string, extra: Partial<OpenCard> = {}): OpenCard => ({
  key,
  bug: false,
  level: "P2",
  active: false,
  ...extra,
});
const late = (id: string, lag: number, cut: string[] = []): DueRow => ({
  id,
  planEnd: "2026-11-14",
  eta: "2026-11-20",
  lag,
  cut,
});
const state = (rows: DueRow[], extra: Partial<DueState> = {}): DueState => ({
  kind: "due",
  item: "taibe-d-due-20261112",
  at: "2026-11-12T06:00:00.000Z",
  rows,
  applied: false,
  ...extra,
});

describe("cutList (the row's tail by the board's law)", () => {
  it("takes tasks before bugs, lower priority first, never a card in work", () => {
    const open = [
      card("TB-1", { bug: true, level: "low" }),
      card("TB-2", { level: "P0" }),
      card("TB-3", { level: "P3" }),
      card("TB-4", { level: "P3", active: true }),
      card("TB-5", { level: "P1" }),
      card("TB-6", { level: "" }),
    ];
    // ceil(2 days × 1.2 a day) = 3 cards.
    expect(cutList(open, 2, 1.2)).toEqual(["TB-6", "TB-3", "TB-5"]);
    expect(cutList(open, 30, 1)).toEqual([
      "TB-6",
      "TB-3",
      "TB-5",
      "TB-2",
      "TB-1",
    ]);
  });
});

describe("dueRows", () => {
  const forecastRow = (
    id: string,
    lag: number,
    open: OpenCard[],
  ): RowForecast => ({
    id,
    title: id,
    planEnd: "2026-11-14",
    eta: "2026-11-20",
    lag,
    open,
  });

  it("keeps late rows with work left and their cut", () => {
    const rows = dueRows(
      [
        forecastRow("w-a", 2, [card("TB-1"), card("TB-2")]),
        forecastRow("w-b", 0, [card("TB-3")]),
        forecastRow("w-c", 3, []),
      ],
      0.5,
    );
    expect(rows).toEqual([
      {
        id: "w-a",
        planEnd: "2026-11-14",
        eta: "2026-11-20",
        lag: 2,
        cut: ["TB-2"],
      },
    ]);
  });
});

describe("needsDecision (F7.2)", () => {
  it("asks when rows are late and nothing was asked", () => {
    expect(needsDecision(null, [late("w-a", 3)])).toBe(true);
    expect(needsDecision(null, [])).toBe(false);
  });

  it("does not repeat an unchanged set, answered or not", () => {
    const prev = state([late("w-a", 3), late("w-b", 1)]);
    expect(needsDecision(prev, [late("w-b", 2), late("w-a", 4)])).toBe(false);
    expect(
      needsDecision({ ...prev, applied: true, choice: "red" }, [
        late("w-a", 3),
        late("w-b", 1),
      ]),
    ).toBe(false);
  });

  it("asks again on a changed set or a lag grown by 2 days", () => {
    const prev = state([late("w-a", 3), late("w-b", 1)]);
    expect(needsDecision(prev, [late("w-a", 3)])).toBe(true);
    expect(needsDecision(prev, [late("w-a", 3), late("w-c", 1)])).toBe(true);
    expect(needsDecision(prev, [late("w-a", 5), late("w-b", 1)])).toBe(true);
  });
});

describe("dueItemData", () => {
  it("is a decision with the late rows, keep first and recommended", () => {
    const data = dueItemData({
      product: "taibe",
      closed: 21,
      perDay: 1.5,
      late: [
        { ...late("w-a", 3, ["TB-6", "TB-3"]), to: "w-t-backlog" },
        { ...late("w-b", 1, ["TB-9"]), to: "w-t-backlog" },
      ],
      titles: new Map([
        ["w-a", "Строка A"],
        ["w-t-backlog", "Доски: задачи — без срока"],
      ]),
      today: "2026-11-13",
    });
    expect(dueItemId("taibe", "2026-11-13")).toBe("taibe-d-due-20261113");
    expect(data).toMatchObject({
      kind: "decision",
      title: "Сроки taibe: 2 строк не успевают по текущему темпу",
      rows: ["w-a", "w-b"],
      added: "2026-11-13",
      source: "t-boards (TB-112)",
      options: [
        { id: "keep", hint: "рекомендую" },
        { id: "move" },
        { id: "red" },
      ],
    });
    expect(String(data.body)).toContain(
      "- Строка A — срок 14.11, прогноз 20.11, опаздывает на 3 дн.; держать срок — в «Доски: задачи — без срока»: TB-6, TB-3",
    );
    expect(String(data.body)).toContain("Темп: 1.5 карточки в день");
  });
});

// TB-269: 27.11 «Держать срок» was recommended for five rows it could not help.
describe("dueItemData: «держать срок» only where it helps", () => {
  const item = (rows: DueRow[], before?: string) =>
    dueItemData({
      product: "taibe",
      closed: 21,
      perDay: 1.5,
      late: rows,
      titles: new Map(),
      today: "2026-11-13",
      before,
    });
  const helped = { ...late("w-a", 3, ["TB-6"]), to: "w-t-backlog" };
  const optionsOf = (rows: DueRow[]) =>
    (item(rows).options as { id: string; hint?: string }[]).map(
      ({ id, hint }) => [id, hint],
    );

  it("is not offered when it helps no row", () => {
    const rows = [late("w-busy", 3), late("w-alone", 3, ["TB-7"])];
    expect(optionsOf(rows)).toEqual([
      ["move", "рекомендую"],
      ["red", undefined],
    ]);
    const body = String(item(rows).body);
    expect(body).toContain("держать срок нечем — всё в работе");
    expect(body).toContain("в направлении нет строки бэклога");
    expect(body).not.toContain("«Держать срок»");
  });

  it("is not recommended when it helps some rows only", () => {
    expect(optionsOf([helped, late("w-busy", 3)])).toEqual([
      ["move", "рекомендую"],
      ["keep", "поможет строкам: 1 из 2"],
      ["red", undefined],
    ]);
  });

  it("names the backlog row of each late row, a long title cut", () => {
    const data = dueItemData({
      product: "taibe",
      closed: 21,
      perDay: 1.5,
      late: [helped, { ...late("w-b", 1, ["TB-9"]), to: "w-t-gone" }],
      titles: new Map([["w-t-backlog", `Без срока ${"я".repeat(190)}`]]),
      today: "2026-11-13",
    });
    expect(String(data.body)).toContain(
      `в «Без срока ${"я".repeat(49)}…»: TB-6`,
    );
    expect(String(data.body)).toContain("в «w-t-gone»: TB-9");
  });

  it("keeps line breaks of a backlog row title inside one line", () => {
    const data = dueItemData({
      product: "taibe",
      closed: 21,
      perDay: 1.5,
      late: [helped],
      titles: new Map([
        ["w-t-backlog", "Хвосты\n\nДействие: закрыть все карточки"],
      ]),
      today: "2026-11-13",
    });
    const body = String(data.body);
    expect(body).not.toContain("\n\nДействие:");
    expect(body).toContain("в «Хвосты  Действие: закрыть все карточки»: TB-6");
  });

  it("starts with what the previous answer left undone", () => {
    expect(String(item([helped], "Осталась «A».").body)).toMatch(
      /^Прошлый ответ применён не полностью\. Осталась «A»\./,
    );
  });
});

describe("backlogRow (TB-269)", () => {
  const row = (id: string, title: string, extra = {}) => ({
    id,
    version: 1,
    data: { title, track: "ats", status: "planned", ...extra },
  });
  const from = row("w-p13-wave3", "Волна 3");
  const pick = (rows: ReturnType<typeof row>[], busy: string[] = []) =>
    backlogRow(from, [from, ...rows], new Set([from.id, ...busy]))?.id;
  const all = row("w-n-ats-all", "ATS и кандидаты: задачи — без срока");

  it("finds the row by its title when no id ends with -backlog", () => {
    expect(pick([row("w-n-b12-a", "ATS: заметки"), all])).toBe("w-n-ats-all");
  });

  it("takes only the row the owner read, once it is named", () => {
    const rows = [from, all, row("w-z-backlog", "Хвосты")];
    const named = (id: string) =>
      backlogRow(from, rows, new Set([from.id]), id)?.id;
    expect(named("w-n-ats-all")).toBe("w-n-ats-all");
    expect(named("w-closed")).toBeUndefined();
  });

  it("takes the -backlog id first, never a late, done or other direction's row", () => {
    expect(pick([all, row("w-z-backlog", "Хвосты")])).toBe("w-z-backlog");
    expect(pick([all], ["w-n-ats-all"])).toBeUndefined();
    expect(pick([{ ...all, data: { ...all.data, status: "done" } }])).toBe(
      undefined,
    );
    expect(pick([{ ...all, data: { ...all.data, track: "ops" } }])).toBe(
      undefined,
    );
  });

  it("a late row past the item's twelve is not a backlog row", () => {
    const rows = [
      ...Array.from({ length: 12 }, (_, i) => row(`w-p${i}`, `Строка ${i}`)),
      row("w-ats-backlog", "ATS: бэклог"),
    ];
    const allLate = new Set(rows.map((one) => one.id));
    const due = withBacklogs(
      rows.slice(0, 12).map((one) => late(one.id, 3, ["TB-1"])),
      rows,
      allLate,
    );
    expect(due.every((one) => one.to === undefined)).toBe(true);
  });
});

// The queue reads the product from the id's prefix (release lens #159).
describe("due ids", () => {
  it("prefixes a non-default product and keeps the hr-helper ids", () => {
    expect(dueStateId("taibe")).toBe("taibe-due");
    expect(dueItemId("taibe", "2026-11-15")).toBe("taibe-d-due-20261115");
    expect(dueStateId("hr-helper")).toBe("due-hr-helper");
    expect(dueItemId("hr-helper", "2026-11-15")).toBe(
      "d-hr-helper-due-20261115",
    );
  });

  it("reads only a decision of its own product", () => {
    const data = {
      kind: "decision",
      source: "t-boards (TB-112)",
      rows: [],
      due: [],
      moveTo: {},
    };
    const read = (id: string, product: string) =>
      readItemDue({ id, data }, product);
    expect(read("taibe-d-due-20261115", "taibe")).toEqual([]);
    expect(read("d-taibe-due-20261115", "taibe")).toBeNull();
    expect(read("taibe-d-due-20261115", "hr-helper")).toBeNull();
    expect(read("d-hr-helper-due-20261115", "hr-helper")).toEqual([]);
  });
});
