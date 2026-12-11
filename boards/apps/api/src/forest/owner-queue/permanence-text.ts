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

// The params are agent text inside the item the owner says «да» to. A line
// break would leave the «Параметры:» list and forge a line such as
// «Действие: …» (Control #601), so every shown text is one line.
const BREAKS = /[\p{Cc}\u2028\u2029]/gu;
const oneLine = (text: string) => text.replace(BREAKS, " ");

// Own keys only: a value "toString" names nothing (GLM #601).
const name = (names: Record<string, string> | undefined, value: string) =>
  names && Object.hasOwn(names, value) ? names[value] : undefined;

export function categoryName(permanence: string): string {
  return name(CATEGORY, permanence) ?? permanence;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const PATHS = FIELDS.map(([path]) => path);

// Paths compare by segment: a key "guard.kind" is not the path guard → kind.
const startsWith = (path: string[], head: string[]) =>
  head.length <= path.length && head.every((key, i) => path[i] === key);

// What FIELDS did not show, at any depth: a key the schema gains later
// (guard.branch) or a known key of another shape (guard as a string). The
// owner confirms what they read, so nothing in the params stays hidden.
function unshown(value: unknown, path: string[]): string[] {
  const under = PATHS.filter((field) => startsWith(field, path));
  if (under.some((field) => field.length === path.length)) return [];
  if (under.length > 0 && isRecord(value)) {
    return Object.entries(value).flatMap(([key, inner]) =>
      unshown(inner, [...path, key]),
    );
  }
  // JSON escapes breaks in a value, not in a key: the key is data too.
  return [`${oneLine(path.join("."))}: ${JSON.stringify(value)}`];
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
    return Number.isNaN(date.getTime()) ? oneLine(value) : time(date);
  }
  if (typeof value === "string") {
    // key is a FIELDS path, not params data; the value is data.
    return name(VALUE[key], value) ?? oneLine(value);
  }
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** The params of a category as «label: value» lines; unknown keys as JSON. */
export function permanenceLines(
  stored: string | undefined,
  time: (date: Date) => string,
): string[] {
  if (!stored) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return [oneLine(stored)];
  }
  if (!isRecord(parsed)) return [oneLine(stored)];
  const params = parsed;
  const lines = FIELDS.flatMap(([path, label]) => {
    const value = at(params, path);
    return value === undefined ? [] : [`${label}: ${shown(path, value, time)}`];
  });
  return [...lines, ...unshown(params, [])];
}
