import { describe, expect, it } from "vite-plus/test";
import { skipsStartupMigrations } from "./skip-startup-migrations";

// TB-150: the deployment runs migrations as t_boards_owner and starts the app
// with SKIP_DB_MIGRATIONS=true; the app role has no DDL.
describe("skipsStartupMigrations (TB-150)", () => {
  it("skips only when the deploy says so", () => {
    expect(skipsStartupMigrations({ SKIP_DB_MIGRATIONS: "true" })).toBe(true);
    expect(skipsStartupMigrations({ SKIP_DB_MIGRATIONS: "1" })).toBe(true);
    expect(skipsStartupMigrations({ SKIP_DB_MIGRATIONS: " True " })).toBe(true);
  });

  it("runs migrations otherwise", () => {
    expect(skipsStartupMigrations({})).toBe(false);
    expect(skipsStartupMigrations({ SKIP_DB_MIGRATIONS: "" })).toBe(false);
    expect(skipsStartupMigrations({ SKIP_DB_MIGRATIONS: "0" })).toBe(false);
    expect(skipsStartupMigrations({ SKIP_DB_MIGRATIONS: "false" })).toBe(false);
  });
});
