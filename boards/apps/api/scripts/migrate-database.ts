// t-boards: applies every database migration and startup fix as the schema
// owner (TB-150). Runs before the app starts, so the app role needs no DDL.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getDatabasePool } from "../src/database";
import { runDatabaseMigrations } from "../src/database/run-database-migrations";

const currentDir = dirname(fileURLToPath(import.meta.url));

await runDatabaseMigrations(`${currentDir}/../drizzle`);
console.log("✅ Database migrated successfully!");
await getDatabasePool().end();
