import { eq, inArray, sql } from "drizzle-orm";
import db, { schema } from "../../../apps/api/src/database";
import type { Tx } from "../../../apps/api/src/forest/tx";

// Another write holding rows (FOR UPDATE) until release(): the code under
// test meets them as «locked» after its lock wait.
async function holdRows(lock: (tx: Tx) => Promise<unknown>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let taken = () => {};
  const lockTaken = new Promise<void>((resolve) => {
    taken = resolve;
  });
  const holder = db.transaction(async (tx) => {
    await lock(tx);
    taken();
    await held;
  });
  await lockTaken;
  return async () => {
    release();
    await holder;
  };
}

export function holdTaskLocks(ids: string[]) {
  return holdRows((tx) =>
    tx
      .select({ id: schema.taskTable.id })
      .from(schema.taskTable)
      .where(inArray(schema.taskTable.id, ids))
      .for("update"),
  );
}

export function holdCardMetaLock(taskId: string) {
  return holdRows((tx) =>
    tx
      .select({ id: schema.cardMetaTable.taskId })
      .from(schema.cardMetaTable)
      .where(eq(schema.cardMetaTable.taskId, taskId))
      .for("update"),
  );
}

// Even a plain read of the table waits, as it does behind TRUNCATE.
export function holdNotificationTable() {
  return holdRows((tx) =>
    tx.execute(sql`LOCK TABLE notification IN ACCESS EXCLUSIVE MODE`),
  );
}
