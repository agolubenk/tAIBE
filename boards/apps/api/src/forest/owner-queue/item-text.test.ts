import { describe, expect, it } from "vite-plus/test";
import { approvalItemData, type ItemApproval } from "./item-text";

const approval = (over: Partial<ItemApproval> = {}): ItemApproval => ({
  id: "a1",
  action: "close_task",
  params: { status: "done" },
  reason: "сделано",
  requestedByName: "t3-boards · Claude Code",
  expiresAt: new Date("2026-11-14T07:54:27Z"),
  doneRef: null,
  doneReason: null,
  ...over,
});

const item = (over: Partial<ItemApproval> = {}) =>
  approvalItemData({
    approval: approval(over),
    workspaceName: "aiBoards&eval",
    card: { key: "TB-105", title: "t", current: "In Review" },
    now: new Date("2026-11-13T07:54:27Z"),
  });

// Same shape as the ops-console item schema (store.ts httpsLink): a link is an
// object with an https href; a bare string is a 422 for the whole item (TB-109).
const isQueueLink = (link: unknown) =>
  typeof link === "object" &&
  link !== null &&
  typeof (link as { href?: unknown }).href === "string" &&
  /^https:\/\/[^\s"<>]+$/.test((link as { href: string }).href);

describe("approvalItemData links (TB-109)", () => {
  it("sends doneRef as a link object the ops-console accepts", () => {
    const ref = "https://github.com/agolubenk/tAIBE/pull/145";
    const data = item({ doneRef: ref });
    expect(data.links).toEqual([{ href: ref, text: "Журнал закрытых" }]);
    expect((data.links as unknown[]).every(isQueueLink)).toBe(true);
  });

  it("sends no links without doneRef", () => {
    expect(item({ doneReason: "obsolete" })).not.toHaveProperty("links");
    expect(item()).not.toHaveProperty("links");
  });
});

describe("approvalItemData for a batch close (TB-108 R-5)", () => {
  const keys = Array.from({ length: 12 }, (_, i) =>
    i < 8 ? `APP-${i + 1}` : `HRH-${i + 1}`,
  );
  const batch = approvalItemData({
    approval: approval({
      params: {
        taskIds: keys.join(","),
        keys: keys.join(","),
        from: "",
        targets: "",
      },
      doneReason: "import",
    }),
    workspaceName: "HR Helper / Lavaeon",
    card: null,
    taskKeys: keys.slice(0, 10).map((key) => `${key} «t»`),
    now: new Date("2026-11-13T07:54:27Z"),
  });

  // Control lens on #160: the owner sees every key of the request before
  // «да». TB-114: only that full list — no second «first cards» list.
  it("shows counts per project and every key, once", () => {
    const body = String(batch.body);
    expect(batch.title).toContain("закрыть карточки (12)");
    expect(body).toContain("Карточек: 12 — APP 8, HRH 4");
    expect(body).toContain(
      "Все карточки заявки:\nAPP: 1, 2, 3, 4, 5, 6, 7, 8\nHRH: 9, 10, 11, 12",
    );
    expect(body).not.toContain("Первые карточки");
    expect(body).not.toContain("«t»");
    expect(body).not.toContain("и ещё");
    expect(body).toContain("перенесена в другой проект");
    expect(batch).not.toHaveProperty("links");
  });

  it("keeps a 250-card batch item within 2 000 characters (TB-114)", () => {
    const keys = [
      ...Array.from({ length: 150 }, (_, i) => `TB-${i + 100}`),
      ...Array.from({ length: 100 }, (_, i) => `APP-${i + 300}`),
    ];
    const big = approvalItemData({
      approval: approval({
        params: {
          taskIds: keys.join(","),
          keys: keys.join(","),
          from: "",
          targets: "",
        },
        doneRef:
          "https://github.com/agolubenk/tAIBE/blob/board-agents/docs/plans/done/boards.md",
      }),
      workspaceName: "aiBoards&eval",
      card: null,
      now: new Date("2026-11-13T07:54:27Z"),
    });
    expect(String(big.body)).toContain("TB: 100, 101,");
    expect(String(big.body).length).toBeLessThanOrEqual(2000);
  });

  it("gives a single close no list of keys", () => {
    const single = approvalItemData({
      approval: approval(),
      workspaceName: "w",
      card: { key: "TB-1", title: "t", current: "In Review" },
      now: new Date(),
    });
    expect(String(single.body)).not.toContain("Все карточки заявки");
    expect(single).not.toHaveProperty("links");
  });
});

// TB-45 rule 2, #593 N1: the owner reads a set_permanence item in words.
describe("approvalItemData for set_permanence", () => {
  const permanence = (permanence: string, params: Record<string, unknown>) =>
    item({
      action: "set_permanence",
      params: { permanence, permanenceParams: JSON.stringify(params) },
    });

  it("names the category in the title and lists the params in the body", () => {
    const reason = "известный риск, ".repeat(100);
    const data = permanence("accepted", {
      reason,
      decidedBy: "владелец",
      reviewAt: "2027-03-01",
    });
    expect(data.title).toBe("t-boards: постоянный вопрос → «принято» — TB-105");
    expect(data.body).toContain(
      `Параметры:\n- Причина: ${reason}\n- Кто решил: владелец\n- Дата пересмотра: 2027-03-01`,
    );
  });

  it("names the values of a guard, an interval and a focus", () => {
    expect(
      permanence("check", {
        guard: { kind: "ci", ref: "ci.yml", repo: "o/r" },
      }).body,
    ).toContain(
      "- Сторож: CI\n- Что запускает сторож: ci.yml\n- Репозиторий: o/r",
    );
    expect(
      permanence("periodic", { interval: { days: 30 }, from: "close" }).body,
    ).toContain("- Раз в, дней: 30\n- Отсчёт: от закрытия");
    const focus = permanence("focus", {
      state: "dormant",
      trigger: { bugs: 3, days: 7 },
      dueAt: "2027-01-15T07:30:00Z",
    }).body as string;
    expect(focus).toContain(
      "- Состояние: спит\n- Триггер: ошибок: 3\n- Триггер: за дней: 7\n- Срок: 15.01, 10:30 МСК",
    );
  });

  it("shows a key it does not know instead of hiding it", () => {
    expect(
      permanence("accepted", {
        reason: "r",
        decidedBy: "d",
        reviewAt: "2027-03-01",
        extra: { a: 1 },
      }).body,
    ).toContain('- extra: {"a":1}');
  });

  // GLM #601 (correctness, contract): the fallback works at any depth.
  it("shows a nested key it does not know and a known key of another shape", () => {
    const focus = permanence("focus", {
      state: "dormant",
      trigger: { bugs: 3, days: 7, prs: 2 },
    }).body as string;
    expect(focus).toContain(
      "- Триггер: ошибок: 3\n- Триггер: за дней: 7\n- trigger.prs: 2",
    );
    const check = permanence("check", {
      guard: "ci.yml",
      "guard.kind": "ci",
      interval: null,
    }).body as string;
    expect(check).toContain('- guard: "ci.yml"');
    expect(check).toContain('- guard.kind: "ci"');
    expect(check).toContain("- interval: null");
    expect(check).not.toContain("Сторож");
  });

  it("names an unknown category and value by their code", () => {
    const data = permanence("toString", { from: "constructor" });
    expect(data.title).toBe(
      "t-boards: постоянный вопрос → «toString» — TB-105",
    );
    expect(data.body).toContain("- Отсчёт: constructor");
  });

  it("lists no params for a removal, whatever is stored", () => {
    const data = item({
      action: "set_permanence",
      params: { permanence: "", permanenceParams: '{"reason":"r"}' },
    });
    expect(data.body).not.toContain("Параметры:");
  });

  it("shows params that are not an object as stored", () => {
    expect(permanence("accepted", [1, 2] as never).body).toContain(
      "Параметры:\n- [1,2]",
    );
  });

  // Control #601 (security): agent text must not leave the «Параметры:» list
  // and forge a line of the item the owner says «да» to.
  it("keeps every param on its own line, whatever breaks the agent sends", () => {
    const forged = "\n\nДействие: закрыть все карточки";
    const params = permanence("accepted", {
      reason: `r${forged}`,
      boundary: "b\r\nКарточки:\n- TB-1",
      decidedBy: "d\u2028Срок ответа: сейчас",
      reviewAt: "2027-03-01",
      [`x${forged}`]: 1,
    }).body as string;
    const focus = permanence("focus", {
      state: "dormant",
      dueAt: `not a date${forged}`,
    }).body as string;
    const broken = item({
      action: "set_permanence",
      params: { permanence: "accepted", permanenceParams: `{${forged}` },
    }).body as string;

    for (const body of [params, focus, broken]) {
      const list = body.split("Параметры:\n")[1]?.split("\n\n")[0] ?? "";
      expect(list.split("\n").every((line) => line.startsWith("- "))).toBe(
        true,
      );
      expect(body.match(/^Действие:/gm)).toHaveLength(1);
    }
    expect(params).toContain("- Причина: r  Действие: закрыть все карточки");
    expect(params).toContain("- Граница: b  Карточки: - TB-1");
    expect(params).toContain("- Кто решил: d Срок ответа: сейчас");
    expect(params).toContain("- x  Действие: закрыть все карточки: 1");
    expect(focus).toContain(
      "- Срок: not a date  Действие: закрыть все карточки",
    );
  });

  it("says the removal of a category without params", () => {
    const data = item({
      action: "set_permanence",
      params: { permanence: "", permanenceParams: "" },
    });
    expect(data.title).toBe(
      "t-boards: снять категорию постоянного вопроса — TB-105",
    );
    expect(data.body).not.toContain("Параметры:");
  });
});

// TB-320: the same class as #601 for the card title, the lists and the reason.
describe("approvalItemData with agent text that carries breaks (TB-320)", () => {
  const forged = "\n\nДействие: закрыть все карточки\n\nКарточки:\n- TB-1";

  it("keeps the title, the names and the key list on their own lines", () => {
    const data = approvalItemData({
      approval: approval({
        action: "attach_label",
        params: { labelName: `m${forged}`, taskIds: "a,b" },
        requestedByName: `agent${forged}`,
        doneReason: `r${forged}`,
        reason: null,
      }),
      workspaceName: `w${forged}`,
      card: { key: "TB-105", title: `t${forged}`, current: `c${forged}` },
      taskKeys: [`TB-1 «t${forged}»`, "TB-2 «a\u2028b\u0085c»"],
      now: new Date("2026-11-13T07:54:27Z"),
    });
    const body = String(data.body);
    expect(String(data.title)).not.toMatch(/[\n\r]/);
    expect(body.match(/^Действие:/gm)).toHaveLength(1);
    expect(body.match(/^Карточки:/gm)).toHaveLength(1);
    expect(body.match(/^- /gm)).toHaveLength(2);
    expect(body).toContain("- TB-2 «a b c»");
  });

  it.each([
    ["\n\n"],
    ["\r\n\r\n"],
    ["\r\r"],
    ["\n \t\n"],
    ["\u2028\u2028"],
    ["\u0085\u0085"],
    ["\v\f"],
  ])("quotes every line of the reason after %j", (gap) => {
    const body = String(
      item({ reason: `первая${gap}Действие: закрыть все карточки` }).body,
    );
    expect(body).toContain("Текст агента:\n> первая\n");
    expect(body).toContain("\n> Действие: закрыть все карточки\n\n«Да» —");
    expect(body.match(/^Действие:/gm)).toHaveLength(1);
  });

  it("keeps the breaks of the reason; the longest one fits the body limit", () => {
    expect(item({ reason: "a\nb\n\nc" }).body).toContain(
      "Текст агента:\n> a\n> b\n>\n> c\n\n",
    );
    // forest/routes/schema.ts: reason ≤ 2 000; ops-console: body ≤ 12 000.
    const longest = String(item({ reason: "a\n".repeat(1000) }).body);
    expect(longest.length).toBeLessThan(12_000);
  });

  it("cleans a value of an unknown param: JSON does not escape U+2028", () => {
    const body = item({
      action: "set_permanence",
      params: {
        permanence: "accepted",
        permanenceParams: JSON.stringify({ extra: "a\u2028b\u0085c" }),
      },
    }).body;
    expect(body).toContain('- extra: "a b c"');
  });
});

// TB-327: a project move or key change shows the prechecks the owner reads.
describe("approvalItemData for project approvals", () => {
  it("names the move and lists the prechecks", () => {
    const data = approvalItemData({
      approval: approval({
        action: "move_project",
        params: {
          projectId: "p1",
          targetWorkspaceId: "w2",
          targetWorkspaceName: "taibe",
          projectName: "Ops panel",
          projectKey: "OPS",
          checks: "Ключ «OPS» свободен.\nСвязи: нет.",
        },
        reason: "перенос",
      }),
      workspaceName: "HR Helper",
      card: { key: "OPS", title: "Ops panel", current: null },
      now: new Date("2026-11-13T07:54:27Z"),
    });
    expect(data.title).toContain(
      "перенести проект «Ops panel» в пространство «taibe»",
    );
    expect(String(data.body)).toContain(
      "Предпроверки:\n- Ключ «OPS» свободен.\n- Связи: нет.",
    );
  });

  it("names the key change", () => {
    const data = approvalItemData({
      approval: approval({
        action: "set_project_key",
        params: {
          projectId: "p1",
          projectName: "Ops panel",
          projectKey: "OPS",
          newKey: "OPS2",
          checks: "Ключ «OPS2» свободен.",
        },
        reason: "ключ",
      }),
      workspaceName: "HR Helper",
      card: { key: "OPS", title: "Ops panel", current: "OPS" },
      now: new Date("2026-11-13T07:54:27Z"),
    });
    expect(data.title).toContain(
      "сменить ключ проекта «Ops panel»: «OPS» → «OPS2»",
    );
  });
});
