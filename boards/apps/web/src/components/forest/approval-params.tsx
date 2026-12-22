import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "@/lib/format";

// [path in the params, field of tasks:card.permanence.fields, its value names];
// the order of the card form. The API keeps the same list for the owner queue
// item (owner-queue/permanence-text.ts).
const FIELDS: [string[], string, string?][] = [
  [["guard", "kind"], "guardKind", "guardKind"],
  [["guard", "ref"], "guardRef"],
  [["guard", "repo"], "guardRepo"],
  [["interval", "days"], "intervalDays"],
  [["interval", "cron"], "intervalCron"],
  [["from"], "from", "from"],
  [["state"], "focusState", "focusState"],
  [["trigger", "bugs"], "triggerBugs"],
  [["trigger", "days"], "triggerDays"],
  [["goal"], "goal"],
  [["dueAt"], "dueAt"],
  [["episodeDays"], "episodeDays"],
  [["reason"], "reason"],
  [["boundary"], "boundary"],
  [["decidedBy"], "decidedBy"],
  [["reviewAt"], "reviewAt"],
  [["returnWhen"], "returnWhen"],
];
const PATHS = FIELDS.map(([path]) => path);

type Line = { label: string; value: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const startsWith = (path: string[], head: string[]) =>
  head.length <= path.length && head.every((key, i) => path[i] === key);

function at(params: Record<string, unknown>, path: string[]): unknown {
  let value: unknown = params;
  for (const key of path) {
    if (!isRecord(value)) return undefined;
    value = value[key];
  }
  return value;
}

// A key the form does not know (or a known key of another shape) is shown
// as JSON: the owner allows only what they can read.
function unshown(value: unknown, path: string[]): Line[] {
  const under = PATHS.filter((field) => startsWith(field, path));
  if (under.some((field) => field.length === path.length)) return [];
  if (under.length > 0 && isRecord(value)) {
    return Object.entries(value).flatMap(([key, inner]) =>
      unshown(inner, [...path, key]),
    );
  }
  return [{ label: path.join("."), value: JSON.stringify(value) }];
}

/** The stored params of set_permanence as «label: value» lines. */
export function permanenceParamLines(
  stored: string | undefined,
  t: TFunction,
): Line[] {
  if (!stored) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    parsed = undefined;
  }
  if (!isRecord(parsed)) {
    return [{ label: t("tasks:card.fields.permanenceParams"), value: stored }];
  }
  const params = parsed;
  const p = "tasks:card.permanence";
  const lines = FIELDS.flatMap(([path, field, names]): Line[] => {
    const value = at(params, path);
    if (value === undefined) return [];
    let text: string;
    if (field === "dueAt" && typeof value === "string") {
      text = Number.isNaN(new Date(value).getTime())
        ? value
        : formatDateTime(value);
    } else if (typeof value === "string") {
      text = names
        ? t(`${p}.${names}.${value}`, { defaultValue: value })
        : value;
    } else {
      text = typeof value === "object" ? JSON.stringify(value) : String(value);
    }
    return [{ label: t(`${p}.fields.${field}`), value: text }];
  });
  return [...lines, ...unshown(params, [])];
}

type ApprovalParamsProps = {
  action: string;
  params: Record<string, string> | null;
};

// The params an agent asks the owner to allow with a category (GLM #601):
// two requests for «periodic» differ only by their schedule.
export function ApprovalParams({ action, params }: ApprovalParamsProps) {
  const { t } = useTranslation();
  if (action !== "set_permanence" || !params?.permanence) return null;
  const lines = permanenceParamLines(params.permanenceParams, t);
  if (lines.length === 0) return null;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-xs">
      {lines.map((line) => (
        <div key={line.label} className="contents">
          <dt className="text-muted-foreground">{line.label}</dt>
          <dd className="whitespace-pre-wrap break-words">{line.value}</dd>
        </div>
      ))}
    </dl>
  );
}
