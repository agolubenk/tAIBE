import type { CardMetaPatch } from "@/fetchers/forest/update-card-meta";
import type { CardMeta } from "./card-types";

// The category of a permanent question (TB-45 R-100…R-104) and its params as
// form text. The API checks the params again (400 permanence_invalid); the
// form marks only what it can see: a required field left empty, a number out
// of range.
export const PERMANENCE_CATEGORIES = [
  "check",
  "periodic",
  "focus",
  "accepted",
] as const satisfies ReadonlyArray<NonNullable<CardMeta["permanence"]>>;
export type PermanenceCategory = (typeof PERMANENCE_CATEGORIES)[number];

export const GUARD_KINDS = ["test", "script", "query", "ci"] as const;
type GuardKind = (typeof GUARD_KINDS)[number];

export type PermanenceDraft = {
  // "none": no category; the API takes null.
  category: PermanenceCategory | "none";
  guardKind: GuardKind;
  guardRef: string;
  guardRepo: string;
  intervalMode: "days" | "cron";
  intervalDays: string;
  intervalCron: string;
  from: "plan" | "close";
  focusState: "dormant" | "focus";
  triggerBugs: string;
  triggerDays: string;
  goal: string;
  dueAt: string;
  episodeDays: string;
  reason: string;
  boundary: string;
  decidedBy: string;
  reviewAt: string;
  returnWhen: string;
};

export type PermanenceField = Exclude<
  keyof PermanenceDraft,
  "category" | "guardKind" | "intervalMode" | "from" | "focusState"
>;

type Params = Record<string, unknown>;

const record = (value: unknown): Params =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Params)
    : {};
const str = (value: unknown) => (typeof value === "string" ? value : "");
const num = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? String(value) : "";
const oneOf = <T extends string>(
  value: unknown,
  options: readonly T[],
  fallback: T,
): T => (options.includes(value as T) ? (value as T) : fallback);

// <input type="datetime-local"> shows local time without a zone; the API
// keeps an ISO instant.
const pad = (value: number) => String(value).padStart(2, "0");
export function isoToLocalInput(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function toPermanenceDraft(meta: CardMeta): PermanenceDraft {
  const params = record(meta.permanenceParams);
  const guard = record(params.guard);
  const interval = record(params.interval);
  const trigger = record(params.trigger);
  return {
    category: meta.permanence ?? "none",
    guardKind: oneOf(guard.kind, GUARD_KINDS, "test"),
    guardRef: str(guard.ref),
    guardRepo: str(guard.repo),
    intervalMode: typeof interval.cron === "string" ? "cron" : "days",
    intervalDays: num(interval.days),
    intervalCron: str(interval.cron),
    from: oneOf(params.from, ["plan", "close"] as const, "plan"),
    focusState: oneOf(params.state, ["dormant", "focus"] as const, "dormant"),
    triggerBugs: num(trigger.bugs),
    triggerDays: num(trigger.days),
    goal: str(params.goal),
    dueAt: params.dueAt ? isoToLocalInput(str(params.dueAt)) : "",
    episodeDays: num(params.episodeDays),
    reason: str(params.reason),
    boundary: str(params.boundary),
    decidedBy: str(params.decidedBy),
    reviewAt: str(params.reviewAt),
    returnWhen: str(params.returnWhen),
  };
}

type Built = { params: Params; invalid: PermanenceField[] };

function builder(draft: PermanenceDraft) {
  const invalid: PermanenceField[] = [];
  const required = (key: PermanenceField) => {
    const value = draft[key].trim();
    if (!value) invalid.push(key);
    return value;
  };
  const optional = (key: PermanenceField) => draft[key].trim() || undefined;
  // An integer in [min, max]; empty is undefined unless required.
  const integer = (
    key: PermanenceField,
    min: number,
    max: number,
    needed: boolean,
  ) => {
    const value = draft[key].trim();
    if (!value) {
      if (needed) invalid.push(key);
      return undefined;
    }
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      invalid.push(key);
      return undefined;
    }
    return parsed;
  };
  return { invalid, required, optional, integer };
}

function buildParams(
  category: PermanenceCategory,
  draft: PermanenceDraft,
  storedDueAt: string | undefined,
): Built {
  const { invalid, required, optional, integer } = builder(draft);
  let params: Params;
  if (category === "check") {
    const repo = optional("guardRepo");
    if (repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(repo))
      invalid.push("guardRepo");
    // A ci guard is matched to a run by repo + workflow path (rule 7).
    if (draft.guardKind === "ci" && repo === undefined)
      invalid.push("guardRepo");
    params = {
      guard: {
        kind: draft.guardKind,
        ref: required("guardRef"),
        ...(repo ? { repo } : {}),
      },
    };
  } else if (category === "periodic") {
    const interval =
      draft.intervalMode === "cron"
        ? { cron: required("intervalCron") }
        : { days: integer("intervalDays", 1, 3650, true) };
    params = { interval, from: draft.from };
  } else if (category === "focus") {
    const bugs = integer("triggerBugs", 1, 1000, false);
    const days = integer("triggerDays", 1, 365, false);
    // The trigger is both numbers or none.
    if ((bugs === undefined) !== (days === undefined)) {
      if (bugs === undefined) invalid.push("triggerBugs");
      else invalid.push("triggerDays");
    }
    const dueLocal = optional("dueAt");
    const parsed = dueLocal ? new Date(dueLocal) : undefined;
    if (parsed && Number.isNaN(parsed.getTime())) invalid.push("dueAt");
    const due = parsed && !Number.isNaN(parsed.getTime()) ? parsed : undefined;
    // The input has minutes only, and the API keeps the string as it came
    // (seconds, no milliseconds): an untouched date keeps the stored string.
    const dueAt =
      storedDueAt && dueLocal === isoToLocalInput(storedDueAt)
        ? storedDueAt
        : due?.toISOString();
    const episodeDays = integer("episodeDays", 1, 90, false);
    params = {
      state: draft.focusState,
      ...(bugs !== undefined && days !== undefined
        ? { trigger: { bugs, days } }
        : {}),
      ...(optional("goal") ? { goal: optional("goal") } : {}),
      ...(dueAt ? { dueAt } : {}),
      ...(episodeDays !== undefined ? { episodeDays } : {}),
    };
  } else {
    // R-104: the review date is required (rule 3).
    const reviewAt = required("reviewAt");
    if (reviewAt && !/^\d{4}-\d{2}-\d{2}$/.test(reviewAt))
      invalid.push("reviewAt");
    params = {
      reason: required("reason"),
      ...(optional("boundary") ? { boundary: optional("boundary") } : {}),
      decidedBy: required("decidedBy"),
      reviewAt,
      ...(optional("returnWhen") ? { returnWhen: optional("returnWhen") } : {}),
    };
  }
  return { params, invalid };
}

// jsonb keeps its own key order: compare by content.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value as Params)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// The category and its params go together; nothing is sent when the form
// shows what is stored.
export function permanenceToPatch(
  meta: CardMeta,
  draft: PermanenceDraft,
): {
  patch: Pick<CardMetaPatch, "permanence" | "permanenceParams">;
  invalid: PermanenceField[];
} {
  if (draft.category === "none") {
    return meta.permanence === null
      ? { patch: {}, invalid: [] }
      : { patch: { permanence: null, permanenceParams: null }, invalid: [] };
  }
  const stored = record(meta.permanenceParams);
  const storedDueAt =
    meta.permanence === "focus" && typeof stored.dueAt === "string"
      ? stored.dueAt
      : undefined;
  const { params, invalid } = buildParams(draft.category, draft, storedDueAt);
  if (invalid.length) return { patch: {}, invalid };
  if (
    draft.category === meta.permanence &&
    canonical(params) === canonical(meta.permanenceParams)
  ) {
    return { patch: {}, invalid: [] };
  }
  return {
    patch: { permanence: draft.category, permanenceParams: params },
    invalid: [],
  };
}
