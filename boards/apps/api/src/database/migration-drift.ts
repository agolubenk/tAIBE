import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type SQL, sql } from "drizzle-orm";

// hash: what the file hashes to now, for the row once the gap is closed.
export type MigrationDrift = { tag: string; when: number; hash: string };

type Journal = { entries: Array<{ idx?: number; tag: string; when: number }> };
type Executor = {
  execute: (query: SQL) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

// The hash that drizzle-orm/migrator (readMigrationFiles) stores for a file.
const fileHash = (path: string) =>
  createHash("sha256").update(readFileSync(path).toString()).digest("hex");

// TB-64. Drizzle runs a migration once and never reads an applied file again.
// A file that grew after a dev server in watch mode applied it (dev base 0069,
// docs/impl/impl-r023-history.md) leaves the database without its tail, and
// nothing says so. drizzle.__drizzle_migrations keeps the hash of every
// applied file under the journal's `when`: a different hash is such a file.
export async function findMigrationDrift(
  db: Executor,
  migrationsFolder: string,
): Promise<MigrationDrift[]> {
  const journal = JSON.parse(
    readFileSync(join(migrationsFolder, "meta/_journal.json"), "utf8"),
  ) as Journal;
  const { rows } = await db.execute(
    sql`SELECT hash, created_at FROM drizzle.__drizzle_migrations`,
  );
  const applied = new Map(
    rows.map((row) => [Number(row.created_at), String(row.hash)]),
  );
  return journal.entries.flatMap(({ tag, when }) => {
    const appliedHash = applied.get(when);
    if (appliedHash === undefined) return [];
    const hash = fileHash(join(migrationsFolder, `${tag}.sql`));
    return appliedHash === hash ? [] : [{ tag, when, hash }];
  });
}

type MigrationRow = { hash: string; created_at: unknown };

// TB-250. The migrator runs a journal entry only when its `when` is above the
// newest applied created_at (drizzle-orm/pg-core/dialect.js), so an entry
// listed after a later one is skipped on a database that already has the later
// one. No row is written for it, so the hash check above cannot see it: the
// database lacks its DDL and nothing says so.
export async function findSkippedMigrations(
  db: Executor,
  migrationsFolder: string,
): Promise<Array<{ tag: string; when: number }>> {
  const journal = JSON.parse(
    readFileSync(join(migrationsFolder, "meta/_journal.json"), "utf8"),
  ) as Journal;
  const { rows } = await db.execute(
    sql`SELECT hash, created_at FROM drizzle.__drizzle_migrations`,
  );
  const applied = new Set(
    (rows as MigrationRow[]).map((row) => Number(row.created_at)),
  );
  if (applied.size === 0) return [];
  const newest = Math.max(...applied);
  return journal.entries
    .filter((entry) => entry.when <= newest && !applied.has(entry.when))
    .map(({ tag, when }) => ({ tag, when }));
}

// The same split as checkMigrationDrift: outside production a skipped entry
// stops the start, in production it is only logged (an old stand must not go
// down on deploy for a gap a person has to close by hand).
export async function checkSkippedMigrations(
  db: Executor,
  migrationsFolder: string,
  {
    production,
    logError = console.error,
  }: { production: boolean; logError?: (message: string) => void },
): Promise<Array<{ tag: string; when: number }>> {
  const skipped = await findSkippedMigrations(db, migrationsFolder);
  if (skipped.length === 0) return skipped;
  const message = [
    `Migrations skipped by drizzle (their \`when\` is below a newer applied migration): ${skipped.map((entry) => `${entry.tag} (${entry.when})`).join(", ")}.`,
    "Drizzle runs an entry only when its `when` is above the newest applied created_at, and writes no row for a skipped one.",
    "Apply their SQL by hand, then record them:",
    ...skipped.map(
      (entry) =>
        `  -- ${entry.tag}\n  INSERT INTO drizzle.__drizzle_migrations (hash, created_at) SELECT '${fileHash(join(migrationsFolder, `${entry.tag}.sql`))}', ${entry.when};`,
    ),
  ].join("\n");
  if (production) {
    logError(`⚠️ ${message}`);
    return skipped;
  }
  throw new Error(message);
}

// TB-250, the static gate for new entries: only the entries that existed
// when the rule was written are grandfathered, by tag. Every other entry must
// have a `when` above all earlier ones, so a later migration appended after a
// bad one cannot hide it.
export const GRANDFATHERED_ENTRIES: ReadonlySet<string> = new Set([
  "0006_rename_active_workspace_to_organization",
  "0025_early_owl",
  "0026_encrypt_notification_preference_secrets",
]);

export function entriesOutOfOrder(
  migrationsFolder: string,
): Array<{ tag: string; when: number; after: string; afterWhen: number }> {
  const journal = JSON.parse(
    readFileSync(join(migrationsFolder, "meta/_journal.json"), "utf8"),
  ) as Journal;
  const found: Array<{
    tag: string;
    when: number;
    after: string;
    afterWhen: number;
  }> = [];
  let max = { tag: "", when: 0 };
  for (const entry of journal.entries) {
    if (entry.when <= max.when && !GRANDFATHERED_ENTRIES.has(entry.tag)) {
      found.push({
        tag: entry.tag,
        when: entry.when,
        after: max.tag,
        afterWhen: max.when,
      });
    }
    if (entry.when > max.when) max = entry;
  }
  return found;
}

// Runs after migrate(). Outside production a drifted migration stops the
// start with a plain error. In production it is only logged: a stand that
// applied a file before it was edited (0077 → 0078 at the split) must not go
// down on deploy for a gap that a person has to close by hand anyway.
export async function checkMigrationDrift(
  db: Executor,
  migrationsFolder: string,
  {
    production,
    logError = console.error,
  }: { production: boolean; logError?: (message: string) => void },
): Promise<MigrationDrift[]> {
  const drift = await findMigrationDrift(db, migrationsFolder);
  if (drift.length === 0) return drift;
  const message = [
    `Applied migrations differ from their files: ${drift.map((entry) => entry.tag).join(", ")}.`,
    "Drizzle does not run an applied migration again, so the database lacks what changed in the file.",
    "Apply the difference by hand or recreate the database (boards/docs/impl/impl-r023-history.md, «Ловушка dev-базы»), then record the new hash:",
    ...drift.map(
      (entry) =>
        `  UPDATE drizzle.__drizzle_migrations SET hash = '${entry.hash}' WHERE created_at = ${entry.when};`,
    ),
  ].join("\n");
  if (production) {
    logError(`⚠️ ${message}`);
    return drift;
  }
  throw new Error(message);
}
