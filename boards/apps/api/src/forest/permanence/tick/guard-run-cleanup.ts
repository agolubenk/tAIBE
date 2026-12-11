import { sql } from "drizzle-orm";
import db from "../../../database";

// Д4: a guard run is kept 92 days; the scheduler deletes at most 1 000 rows a
// run, the oldest first.
export const GUARD_RUN_KEEP_DAYS = 92;
export const GUARD_RUN_DELETE_LIMIT = 1000;

type Writer = Pick<typeof db, "execute">;

// Two rows of a card stay at any age (Д4): the run with the greatest order
// key (rule 7) and the newest red row with a bug — rule 7 reads it to decide
// between a comment in the open bug and a new bug. The second is kept even
// when its bug is closed: without it, rule 7 would find an older red row
// whose bug may still be open.
// The cutoff goes as an ISO string: a Date param would reach the driver as
// local time, and ::timestamp drops the zone (write-card-meta.ts).
export async function cleanGuardRuns(now: Date, writer: Writer = db) {
  const cutoff = new Date(now.getTime() - GUARD_RUN_KEEP_DAYS * 86_400_000);
  const result = await writer.execute(sql`
    DELETE FROM guard_run WHERE id IN (
      SELECT g.id FROM guard_run g
      WHERE g.ran_at < ${cutoff.toISOString()}::timestamp
        AND g.id <> (
          SELECT k.id FROM guard_run k WHERE k.task_id = g.task_id
          ORDER BY k.run_created_at DESC, k.attempt DESC, k.run_id DESC
          LIMIT 1
        )
        AND g.id IS DISTINCT FROM (
          SELECT r.id FROM guard_run r
          WHERE r.task_id = g.task_id AND r.status = 'red'
            AND r.bug_task_id IS NOT NULL
          ORDER BY r.run_created_at DESC, r.attempt DESC, r.run_id DESC
          LIMIT 1
        )
      ORDER BY g.ran_at
      LIMIT ${GUARD_RUN_DELETE_LIMIT}
    )
  `);
  return result.rowCount ?? 0;
}
