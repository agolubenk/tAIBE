import { eq } from "drizzle-orm";
import db from "../../database";
import { taskLeaseTable } from "../../database/forest-schema";

// «Отпусти на минуту»: a waiting session asks the holder to free the card
// soon. The lease is not taken away — its expiry is capped to at most a minute
// from now, so a working holder renews it on its next step and the card goes
// to the next session when the holder is gone.
export const LEASE_RELEASE_GRACE_SECONDS = 60;

export function capLeaseExpiry(expiresAt: Date, now: Date) {
  const cap = new Date(now.getTime() + LEASE_RELEASE_GRACE_SECONDS * 1000);
  return expiresAt.getTime() <= cap.getTime() ? expiresAt : cap;
}

export async function requestLeaseRelease(taskId: string, now = new Date()) {
  return db.transaction(async (tx) => {
    const [lease] = await tx
      .select({ expiresAt: taskLeaseTable.expiresAt })
      .from(taskLeaseTable)
      .where(eq(taskLeaseTable.taskId, taskId))
      .for("update");
    if (!lease || lease.expiresAt.getTime() <= now.getTime()) {
      return { expiresAt: null };
    }
    const expiresAt = capLeaseExpiry(lease.expiresAt, now);
    if (expiresAt.getTime() === lease.expiresAt.getTime()) {
      return { expiresAt };
    }
    await tx
      .update(taskLeaseTable)
      .set({ expiresAt })
      .where(eq(taskLeaseTable.taskId, taskId));
    return { expiresAt };
  });
}
