// A count keyed by a name from Notion (a block type or a property value).
// An own property write keeps `constructor`, `toString` or `__proto__` from
// reaching the prototype and reading a function as the count.
export function incrementCount(
  table: Record<string, number>,
  key: string,
  by = 1,
): void {
  const current = Object.hasOwn(table, key) ? (table[key] as number) : 0;
  Object.defineProperty(table, key, {
    value: current + by,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}
