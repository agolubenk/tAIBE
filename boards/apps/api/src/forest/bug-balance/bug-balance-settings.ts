import { z } from "../../openapi";

// TB-171 (TB-23 S23-5, R-073): the product's bug thresholds live in
// workspace.metadata under one key. The key belongs to the bug-balance route:
// an organization update keeps the stored value (see keepBugBalance).
export const BUG_BALANCE_KEY = "bugBalance";

export const bugBalanceSettingsSchema = z
  .object({
    openBugs: z.number().int().min(1).max(100_000).nullable().openapi({
      description:
        "Open bugs at which the product is over its limit; null — no limit.",
    }),
    weeklyGrowth: z.number().int().min(1).max(10_000).nullable().openapi({
      description:
        "Net bug growth over 7 days (new bugs minus closed bugs) at which the product is over its limit; null — no limit.",
    }),
  })
  .strict();

export type BugBalanceSettings = z.infer<typeof bugBalanceSettingsSchema>;

export const NO_LIMITS: BugBalanceSettings = {
  openBugs: null,
  weeklyGrowth: null,
};

export function parseMetadata(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

// A stored value that no longer parses reads as «no limits»: the Pulse must
// not fail because of an old or hand-edited value.
export function readBugBalance(
  metadata: Record<string, unknown>,
): BugBalanceSettings {
  const parsed = bugBalanceSettingsSchema.safeParse(metadata[BUG_BALANCE_KEY]);
  return parsed.success ? parsed.data : NO_LIMITS;
}

// The metadata an organization update writes: whatever the caller sent, with
// the stored bug-balance key in place of the caller's. The update replaces
// metadata as a whole (better-auth), so without this a save of the workspace
// name from an old client would drop the thresholds.
export function keepBugBalance(
  incoming: Record<string, unknown>,
  stored: Record<string, unknown>,
): Record<string, unknown> {
  const { [BUG_BALANCE_KEY]: _ignored, ...rest } = incoming;
  return BUG_BALANCE_KEY in stored
    ? { ...rest, [BUG_BALANCE_KEY]: stored[BUG_BALANCE_KEY] }
    : rest;
}

// At the limit counts as over: a limit of 20 open bugs is reached by the 20th.
export function overLimits(
  settings: BugBalanceSettings,
  counts: { openBugs: number; weeklyGrowth: number },
) {
  return {
    openBugs:
      settings.openBugs !== null && counts.openBugs >= settings.openBugs,
    weeklyGrowth:
      settings.weeklyGrowth !== null &&
      counts.weeklyGrowth >= settings.weeklyGrowth,
  };
}
