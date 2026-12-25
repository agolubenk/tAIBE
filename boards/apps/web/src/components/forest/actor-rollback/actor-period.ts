// R-023 rule 2: the period of a bulk rollback is required; the panel offers
// four presets, 24 hours by default, and asks to confirm "all".

export const ACTOR_PERIODS = ["hour", "day", "week", "all"] as const;
export type ActorPeriod = (typeof ACTOR_PERIODS)[number];
export const DEFAULT_ACTOR_PERIOD: ActorPeriod = "day";

export const HOUR_MS = 3_600_000;

// TB-43 leaf (label `local`): the body is the leaf's work; the contract is
// this comment and the constants above.
//
// - Returns `since` of the period as `Date.toISOString()`.
// - "hour": now − 1 h; "day": now − 24 h; "week": now − 7 × 24 h. Exact
//   milliseconds from `now.getTime()`: no calendar days, no time zone.
// - "all": `new Date(0).toISOString()`, "1970-01-01T00:00:00.000Z".
// - There is no `until`: the period stays open, so an edit made between two
//   portions is counted and the server answers 409 plan_changed (rule 4).
// - Pure: `now` is not changed.
export function periodSince(period: ActorPeriod, now: Date): string {
  if (period === "all") return new Date(0).toISOString();
  const hours = period === "hour" ? 1 : period === "day" ? 24 : 24 * 7;
  return new Date(now.getTime() - hours * HOUR_MS).toISOString();
}
