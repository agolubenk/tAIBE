// t-boards: applies every database migration and startup fix as the schema
// owner (TB-150). Runs before the app starts, so the app role needs no DDL.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getDatabasePool } from "../src/database";
import { runDatabaseMigrations } from "../src/database/run-database-migrations";

const currentDir = dirname(fileURLToPath(import.meta.url));

try {
  await runDatabaseMigrations(`${currentDir}/../drizzle`);
} catch (error) {
  if (error instanceof Error && error.message.includes("(EACCES)")) {
    console.error(
      "migrate: no access to a secret file (EACCES) — re-run install.sh to apply the secret owners (TB-150)",
    );
  }
  throw error;
}
console.log("✅ Database migrated successfully!");
await getDatabasePool().end();
