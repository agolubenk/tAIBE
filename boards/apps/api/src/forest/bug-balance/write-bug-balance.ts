import { eq } from "drizzle-orm";
import db from "../../database";
import { workspaceTable } from "../../database/schema";
import { HTTPException } from "hono/http-exception";
import {
  BUG_BALANCE_KEY,
  type BugBalanceSettings,
  parseMetadata,
} from "./bug-balance-settings";

// Writes the one metadata key under a lock of the workspace row: other keys
// stay as they are, and two saves at once do not lose each other's keys.
export async function writeBugBalance(
  workspaceId: string,
  settings: BugBalanceSettings,
): Promise<BugBalanceSettings> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ metadata: workspaceTable.metadata })
      .from(workspaceTable)
      .where(eq(workspaceTable.id, workspaceId))
      .for("update");
    if (!row) throw new HTTPException(404, { message: "Workspace not found" });
    const metadata = {
      ...parseMetadata(row.metadata),
      [BUG_BALANCE_KEY]: settings,
    };
    await tx
      .update(workspaceTable)
      .set({ metadata: JSON.stringify(metadata) })
      .where(eq(workspaceTable.id, workspaceId));
    return settings;
  });
}
