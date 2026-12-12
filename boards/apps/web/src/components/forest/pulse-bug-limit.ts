// TB-171: the server's bounds of each limit (bug-balance-settings.ts).
export const LIMIT_MAX = { openBugs: 100_000, weeklyGrowth: 10_000 } as const;

// A limit field. Empty is no limit (null); a whole number from 1 to max is the
// limit; anything else is invalid (undefined).
export function parseLimit(
  text: string,
  max: number,
): number | null | undefined {
  const value = text.trim();
  if (value === "") return null;
  if (!/^\d+$/.test(value)) return undefined;
  const limit = Number(value);
  return limit >= 1 && limit <= max ? limit : undefined;
}

// «+3», «0», «−2»: the sign says which way the bug count went this week.
export function signed(value: number): string {
  if (value > 0) return `+${value}`;
  if (value < 0) return `−${Math.abs(value)}`;
  return "0";
}
