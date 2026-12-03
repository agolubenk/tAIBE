import { EMAIL_CHANGE_MAX_PER_HOUR } from "@kaneo/permissions";
import { eq } from "drizzle-orm";
import * as z from "zod";
import { schema } from "../database";
import { rateId, type Tx } from "./rows";

// TB-31 R-8: starts and «Send again» of one user, together, per hour. Not the
// better-auth limiter: its key is the IP and the path. One `verification`
// row `tb-email-rate:<userId>` with a fixed window; call under `lockUser`.
const table = schema.verificationTable;
const WINDOW_MS = 60 * 60 * 1000;

const RateValue = z.object({
  count: z.number().int().min(0),
  windowStart: z.iso.datetime(),
});

function readRate(value: string | undefined): z.infer<typeof RateValue> | null {
  if (value === undefined) return null;
  try {
    return RateValue.parse(JSON.parse(value));
  } catch {
    return null;
  }
}

/**
 * Counts one more send. False — the user has EMAIL_CHANGE_MAX_PER_HOUR in
 * the current window; nothing is written then.
 */
export async function takeEmailChangeSend(
  tx: Tx,
  userId: string,
  now = new Date(),
): Promise<boolean> {
  const [row] = await tx
    .select({ value: table.value })
    .from(table)
    .where(eq(table.identifier, rateId(userId)))
    .limit(1);
  const current = readRate(row?.value);
  const live =
    current !== null &&
    Date.parse(current.windowStart) + WINDOW_MS > now.getTime();
  if (live && current.count >= EMAIL_CHANGE_MAX_PER_HOUR) return false;
  const next = live
    ? { count: current.count + 1, windowStart: current.windowStart }
    : { count: 1, windowStart: now.toISOString() };
  await tx.delete(table).where(eq(table.identifier, rateId(userId)));
  await tx.insert(table).values({
    identifier: rateId(userId),
    value: JSON.stringify(next),
    expiresAt: new Date(Date.parse(next.windowStart) + WINDOW_MS),
  });
  return true;
}
