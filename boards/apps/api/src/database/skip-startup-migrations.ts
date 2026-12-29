// TB-150: the deploy runs migrations as the schema owner before the app
// starts; the app role has no DDL, so it skips them.
export function skipsStartupMigrations(
  env: { SKIP_DB_MIGRATIONS?: string } = process.env,
): boolean {
  const value = env.SKIP_DB_MIGRATIONS?.trim().toLowerCase();
  return value === "1" || value === "true";
}
