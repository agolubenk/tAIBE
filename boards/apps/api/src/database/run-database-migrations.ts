import { sql } from "drizzle-orm";
import { realignAgentRoles } from "../agent-identity/realign-agent-roles";
import { migrateColumns } from "../migrations/column-migration";
import { migrateGitHubIntegration } from "../plugins/github/migration";
import { migrateApiKeyReferenceId } from "../utils/migrate-apikey-reference-id";
import { migrateBrevnaColumns } from "../utils/migrate-brevna-columns";
import { migrateNotebookMaskedSearch } from "../utils/migrate-notebook-masked-search";
import { migrateNotificationPreferencesSchema } from "../utils/migrate-notification-preferences-schema";
import { migrateSessionColumn } from "../utils/migrate-session-column";
import { migrateWorkspaceUserEmail } from "../utils/migrate-workspace-user-email";
import { seedDefaultWorkspaceRoles } from "../utils/seed-default-workspace-roles";
import { getDatabase } from ".";
import { migrateWithDriftCheck } from "./migrate-with-drift-check";
import { prepareDatabaseStartup } from "./prepare-database-startup";
import { waitForDatabase } from "./wait-for-database";

export async function runDatabaseMigrations(migrationsFolder: string) {
  await prepareDatabaseStartup({
    waitForDatabase: async () => {
      await waitForDatabase({
        query: async () => {
          await getDatabase().execute(sql`SELECT 1`);
        },
      });
    },
    runStartupMigrations: async () => {
      await migrateWorkspaceUserEmail();
      await migrateSessionColumn();

      console.log("🔄 Migrating database...");
      // migrate(), then TB-64: an applied migration whose file changed afterwards.
      await migrateWithDriftCheck(getDatabase(), migrationsFolder);
      console.log("✅ Database migrated successfully!");
      // Renames rows of "column", so it runs after the migrations that create
      // the table: before them a fresh database has no "column" and startup fails.
      await migrateBrevnaColumns();
      await migrateNotebookMaskedSearch();
    },
  });

  // After Drizzle migrations: apikey table must exist so we can align columns
  // with Better Auth (reference_id + nullable user_id).
  await migrateApiKeyReferenceId();

  await migrateNotificationPreferencesSchema();
  await migrateGitHubIntegration();
  await migrateColumns();
  await seedDefaultWorkspaceRoles();
  await realignAgentRoles();
}
