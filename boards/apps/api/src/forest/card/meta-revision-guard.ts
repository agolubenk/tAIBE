import { and, desc, eq } from "drizzle-orm";
import db from "../../database";
import { agentJournalTable } from "../../database/forest-schema";
import type { ForestActor } from "../actor";
import { writeJournal } from "../journal";

// TB-146. An agent that writes card fields without expectedMetaRevision can
// still overwrite the owner's edit. Step 1 counts those writes per caller and
// journals them; step 2 refuses them once the counter of the caller is 0 for
// three days in a row. The owner's own writes are never touched.

export const META_WRITE_MISSING_ACTION = "card.meta.missing_revision";
// The day counter reads the journal: one row per write without the field.
const CLEAN_DAYS = 3;

// The caller as the counter groups it: the actor id (a key, a bearer session,
// an agent user) with the session label it sent.
function callerOf(actor: ForestActor): string {
  return actor.id;
}

// Step 1: the write went through as before; the journal keeps it and names
// the caller and its session context, so the counter can be read per caller.
export async function journalMissingMetaRevision(
  workspaceId: string,
  actor: ForestActor,
  taskId: string,
): Promise<void> {
  await writeJournal({
    workspaceId,
    actor,
    action: META_WRITE_MISSING_ACTION,
    targetType: "task",
    targetId: taskId,
    outcome: "allowed",
    detail: `no expectedMetaRevision; caller ${callerOf(actor)}`,
  });
}

type Missing = { cleanDays: number; refused: boolean };

// Step 2: the days since the caller's last write without the field. A caller
// with no such write ever is not refused: it proved nothing yet.
export async function missingRevisionState(
  workspaceId: string,
  actor: ForestActor,
  now: Date = new Date(),
): Promise<Missing> {
  const [last] = await db
    .select({ createdAt: agentJournalTable.createdAt })
    .from(agentJournalTable)
    .where(
      and(
        eq(agentJournalTable.action, META_WRITE_MISSING_ACTION),
        eq(agentJournalTable.actorId, callerOf(actor)),
        eq(agentJournalTable.workspaceId, workspaceId),
      ),
    )
    .orderBy(desc(agentJournalTable.createdAt))
    .limit(1);
  if (!last) return { cleanDays: 0, refused: false };
  const days = Math.floor(
    (now.getTime() - last.createdAt.getTime()) / 86_400_000,
  );
  return { cleanDays: days, refused: days >= CLEAN_DAYS };
}

export const MISSING_REVISION_ERROR =
  "read the card meta (forest_get_card_meta) and send expectedMetaRevision with the write";
