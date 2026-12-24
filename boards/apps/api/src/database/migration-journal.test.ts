import { resolve } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { newestEntryOutOfOrder } from "./migration-drift";

const migrationsFolder = resolve(__dirname, "../../drizzle");

// TB-250, the gate: a new journal entry must have a `when` above every
// earlier one, or drizzle skips it on a database that has the later one.
describe("migration journal (TB-250)", () => {
  it("the newest entry is above every earlier one", () => {
    expect(newestEntryOutOfOrder(migrationsFolder)).toBeNull();
  });
});
