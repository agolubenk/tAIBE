// TB-171: a limit field. Empty is no limit (null); a whole number from 1 is
// the limit; anything else is invalid (undefined).
export function parseLimit(text: string): number | null | undefined {
  const value = text.trim();
  if (value === "") return null;
  if (!/^\d+$/.test(value)) return undefined;
  const limit = Number(value);
  return limit >= 1 && limit <= 100_000 ? limit : undefined;
}

// «+3», «0», «−2»: the sign says which way the bug count went this week.
export function signed(value: number): string {
  if (value > 0) return `+${value}`;
  if (value < 0) return `−${Math.abs(value)}`;
  return "0";
}
