import { z } from "../../openapi";

// TB-45 rule 7: «up to 500 UTF-16 units, as zod counts them».
export const GUARD_SUMMARY_MAX = 500;
// Rule 7: both guard-run routes refuse a body over 8 KB with 413.
export const GUARD_RUN_BODY_MAX = 8 * 1024;

const isoTime = z.iso.datetime({ offset: true });

export const cardGuardRunBody = z
  .object({
    status: z.enum(["green", "red"]),
    // No user:password@ before the host: a run link has none, and the link
    // goes into the bug card and its comments.
    runUrl: z
      .string()
      .max(2000)
      .regex(
        /^https?:\/\/[^\s/?#@]+(?:[/?#]\S*)?$/,
        "an http(s) link to the run, without user:password@",
      )
      .openapi({
        description:
          "An http(s) link to the run, without user:password@ before the host; secrets in it are stored as [REDACTED:<kind>].",
      }),
    summary: z.string().max(GUARD_SUMMARY_MAX).optional().openapi({
      description:
        "At most 500 UTF-16 units; secrets in it are stored as [REDACTED:<kind>].",
    }),
    source: z.enum(["manual", "script"]).optional().openapi({
      description: "manual (default) or script.",
    }),
    ranAt: isoTime,
    runCreatedAt: isoTime.optional().openapi({
      description: "The run's order time; ranAt if not sent.",
    }),
    attempt: z.number().int().min(1).max(10_000).optional().openapi({
      description: "The attempt of the run; 1 if not sent.",
    }),
    runId: z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER)
      .optional()
      .openapi({ description: "Breaks a tie of the order; 0 if not sent." }),
  })
  .strict()
  .openapi("ForestCardGuardRunRequest");

export const guardRunResultSchema = z
  .object({
    id: z.string(),
    duplicate: z.boolean().openapi({
      description: "The card already had a run with this runUrl: nothing new.",
    }),
    applied: z.boolean().openapi({
      description:
        "The run is newer than the last one by (runCreatedAt, attempt, runId): it moves the card's result, streak and bug. An older run is a history row only.",
    }),
    bugTaskId: z.string().nullable(),
    bugCreated: z.boolean(),
    commented: z.boolean().openapi({
      description: "A comment with the run went into the open bug.",
    }),
  })
  .openapi("ForestGuardRunResult");
