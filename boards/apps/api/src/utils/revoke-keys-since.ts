import { and, eq, gte, inArray } from "drizzle-orm";
import db, { schema } from "../database";
import { agentProfileTable } from "../database/forest-schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * TB-31 «This wasn't me» (R-6 passkey alert, R-4 email change): whoever knew
 * the password may have added a key. In the caller's transaction: the API
 * keys of the user and of the user's agents made at or after `since`, and
 * every session of the user. An agent's key has the agent user as
 * `reference_id`; the agent's owner is `agent_profile.owner_id`.
 * Returns the agents that lost a key: their sockets close too.
 */
export async function revokeKeysAndSessionsSince(
  tx: Tx,
  userId: string,
  since: Date,
): Promise<string[]> {
  const agents = await tx
    .select({ id: agentProfileTable.userId })
    .from(agentProfileTable)
    .where(eq(agentProfileTable.ownerId, userId));
  const removedKeys = await tx
    .delete(schema.apikeyTable)
    .where(
      and(
        inArray(schema.apikeyTable.referenceId, [
          userId,
          ...agents.map((agent) => agent.id),
        ]),
        gte(schema.apikeyTable.createdAt, since),
      ),
    )
    .returning({ referenceId: schema.apikeyTable.referenceId });
  await tx
    .delete(schema.sessionTable)
    .where(eq(schema.sessionTable.userId, userId));
  return [
    ...new Set(
      removedKeys.map((key) => key.referenceId).filter((id) => id !== userId),
    ),
  ];
}
