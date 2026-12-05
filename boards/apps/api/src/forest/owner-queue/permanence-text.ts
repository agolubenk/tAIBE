// The owner reads a set_permanence item in words (TB-45 rule 2, #593 N1):
// the category by its name and each param as «label: value», in the order of
// the card form. The stored params are canonical JSON ("" — none).

const CATEGORY: Record<string, string> = {
  check: "проверка",
  periodic: "периодическая",
  focus: "фокус",
  accepted: "принято",
};

const VALUE: Record<string, Record<string, string>> = {
  kind: { test: "тест", script: "скрипт", query: "запрос", ci: "CI" },
  from: { plan: "от плана", close: "от закрытия" },
  state: { dormant: "спит", focus: "в фокусе" },
};

// [path in the params, label]; the API schema is strict, so these are all the
// keys a category can have (permanence-params.ts).
const FIELDS: [string[], string][] = [
  [["guard", "kind"], "Сторож"],
  [["guard", "ref"], "Что запускает сторож"],
  [["guard", "repo"], "Репозиторий"],
  [["interval", "days"], "Раз в, дней"],
  [["interval", "cron"], "Cron"],
  [["from"], "Отсчёт"],
  [["state"], "Состояние"],
  [["trigger", "bugs"], "Триггер: ошибок"],
  [["trigger", "days"], "Триггер: за дней"],
  [["goal"], "Цель"],
  [["dueAt"], "Срок"],
  [["episodeDays"], "Длина эпизода, дней"],
  [["reason"], "Причина"],
  [["boundary"], "Граница"],
  [["decidedBy"], "Кто решил"],
  [["reviewAt"], "Дата пересмотра"],
  [["returnWhen"], "Вернуться, когда"],
];

export function categoryName(permanence: string): string {
  return CATEGORY[permanence] ?? permanence;
}

function at(params: Record<string, unknown>, path: string[]): unknown {
  let value: unknown = params;
  for (const key of path) {
    if (value === null || typeof value !== "object") return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function shown(path: string[], value: unknown, time: (d: Date) => string) {
  const key = path[path.length - 1] ?? "";
  if (key === "dueAt" && typeof value === "string") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : time(date);
  }
  if (typeof value === "string") return VALUE[key]?.[value] ?? value;
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** The params of a category as «label: value» lines; unknown keys as JSON. */
export function permanenceLines(
  stored: string | undefined,
  time: (date: Date) => string,
): string[] {
  if (!stored) return [];
  let params: Record<string, unknown>;
  try {
    params = JSON.parse(stored) as Record<string, unknown>;
  } catch {
    return [stored];
  }
  const lines = FIELDS.flatMap(([path, label]) => {
    const value = at(params, path);
    return value === undefined ? [] : [`${label}: ${shown(path, value, time)}`];
  });
  // A key the schema gains later is still shown, not hidden from the owner.
  const known = new Set(FIELDS.map(([path]) => path[0]));
  for (const [key, value] of Object.entries(params)) {
    if (!known.has(key)) lines.push(`${key}: ${JSON.stringify(value)}`);
  }
  return lines;
}
