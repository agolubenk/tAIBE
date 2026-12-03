import { Cron } from "croner";
import { z } from "../../openapi";

// The categories of a permanent question (R-100…R-104, TB-45 spec «Модель»).
export const PERMANENCE = ["check", "periodic", "focus", "accepted"] as const;
export type Permanence = (typeof PERMANENCE)[number];

const text = (max: number) => z.string().trim().min(1).max(max);

// A ci guard is matched to a CI run by repo + workflow path (rule 7): one
// board space serves every product, and workflow names can repeat.
const guard = z
  .object({
    kind: z.enum(["test", "script", "query", "ci"]),
    ref: text(500),
    repo: z
      .string()
      .regex(/^[\w.-]+\/[\w.-]+$/)
      .optional(),
  })
  .strict()
  .refine((g) => g.kind !== "ci" || g.repo !== undefined, {
    message: "a ci guard needs repo as owner/name: no run would match it",
    path: ["repo"],
  });

// At most once a day (R-102). The gap is 23 h, not 24: a daily cron over a
// daylight-saving change is 23 h apart once a year.
const MIN_GAP_MS = 23 * 3600_000;
const cron = text(120).refine(
  (expression) => {
    try {
      const runs = new Cron(expression, {
        paused: true,
        timezone: "UTC",
      }).nextRuns(8);
      if (runs.length === 0) return false;
      for (let i = 1; i < runs.length; i++) {
        const gap = (runs[i]?.getTime() ?? 0) - (runs[i - 1]?.getTime() ?? 0);
        if (gap < MIN_GAP_MS) return false;
      }
      return true;
    } catch {
      return false;
    }
  },
  { message: "a cron expression that runs at most once a day" },
);

export const scheduleSchema = z.union([
  z.object({ days: z.number().int().min(1).max(3650) }).strict(),
  z.object({ cron }).strict(),
]);

const PARAMS = {
  check: z.object({ guard }).strict(),
  periodic: z
    .object({
      interval: scheduleSchema,
      // plan: the next point after the last due date; close: the interval
      // counts from the close of the last episode.
      from: z.enum(["plan", "close"]),
    })
    .strict(),
  focus: z
    .object({
      state: z.enum(["dormant", "focus"]),
      trigger: z
        .object({
          bugs: z.number().int().min(1).max(1000),
          days: z.number().int().min(1).max(365),
        })
        .strict()
        .optional(),
      goal: text(500).optional(),
      dueAt: z.iso.datetime().optional(),
      // Д3: an episode lasts 7 days unless the owner sets another length.
      episodeDays: z.number().int().min(1).max(90).optional(),
    })
    .strict(),
  // R-104: the review date is required (rule 3).
  accepted: z
    .object({
      reason: text(2000),
      boundary: text(500).optional(),
      decidedBy: text(200),
      reviewAt: z.iso.date(),
      returnWhen: text(1000).optional(),
    })
    .strict(),
} satisfies Record<Permanence, z.ZodType>;

export type PermanenceParams = Record<string, unknown>;

// Checks the params against the category; the issues name the field.
export function parsePermanenceParams(
  permanence: Permanence,
  params: unknown,
): { ok: true; params: PermanenceParams } | { ok: false; message: string } {
  const parsed = PARAMS[permanence].safeParse(params);
  if (parsed.success) return { ok: true, params: parsed.data };
  const issue = parsed.error.issues[0];
  const at = issue?.path.length ? `${issue.path.join(".")}: ` : "";
  return {
    ok: false,
    message: `permanenceParams for ${permanence} — ${at}${issue?.message ?? "invalid"}`,
  };
}
