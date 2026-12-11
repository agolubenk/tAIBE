import { eq, inArray, sql } from "drizzle-orm";
import db from "../../../database";
import { cardMetaTable } from "../../../database/forest-schema";
import { taskTable } from "../../../database/schema";
import { publishEvent } from "../../../events";
import { withJobLease } from "../../../scheduler/leader-lock";
import { writeCardMeta } from "../../card/write-card-meta";
import { setHistoryActor } from "../../history/history-fields";
import type { Tx } from "../../tx";
import { parsePermanenceParams } from "../permanence-params";
import { PERMANENCE_ACTOR } from "../permanent-status";
import { createEpisode, currentEpisodes } from "./episodes";
import { writeFocusSummary } from "./write-focus-summary";
import { cleanGuardRuns } from "./guard-run-cleanup";
import { type CardState, planCard, type TickAction } from "./plan-card";

export const PERMANENCE_TICK_LEASE = "permanence-tick";

const CARD_FIELDS = {
  taskId: cardMetaTable.taskId,
  workspaceId: cardMetaTable.workspaceId,
  permanence: cardMetaTable.permanence,
  permanenceParams: cardMetaTable.permanenceParams,
  nextDueAt: cardMetaTable.nextDueAt,
};

type Event = [type: string, data: Record<string, unknown>];

// A card_meta row held by a stuck transaction must not hold the whole pass:
// the loop is sequential and the guard_run cleanup runs after it. 55P03 is
// caught per card and marks the pass degraded (Control #602).
export const CARD_LOCK_WAIT = "2s";

export type TickOutcome = {
  degraded?: boolean;
  episodes: number;
  summaries: number;
  dueDates: number;
  cleaned: number;
};

// Rule 6 of the TB-45 spec, every 15 minutes on one instance (the lease).
export async function runPermanenceTick(): Promise<Partial<TickOutcome>> {
  return withJobLease(
    PERMANENCE_TICK_LEASE,
    () => permanencePass(new Date()),
    () => ({}),
  );
}

// One pass. A card that needs nothing costs no lock: the plan is read first
// and checked again under the lock of the card_meta row.
export async function permanencePass(now: Date): Promise<TickOutcome> {
  const outcome: TickOutcome = {
    episodes: 0,
    summaries: 0,
    dueDates: 0,
    cleaned: 0,
  };
  const cards = await db
    .select(CARD_FIELDS)
    .from(cardMetaTable)
    .where(inArray(cardMetaTable.permanence, ["periodic", "focus"]));
  const episodes = await currentEpisodes(
    db,
    cards.map((card) => card.taskId),
  );
  for (const card of cards) {
    try {
      const plan = await planCard(db, card, episodes.get(card.taskId), now);
      if (plan.kind === "none") continue;
      const done = await processCard(card.taskId, now);
      if (done === "periodic_episode" || done === "focus_episode") {
        outcome.episodes += 1;
      } else if (done === "focus_end") outcome.summaries += 1;
      else if (done === "set_due") outcome.dueDates += 1;
    } catch (error) {
      outcome.degraded = true;
      console.error(`permanence-tick: card ${card.taskId} failed`, error);
    }
  }
  try {
    outcome.cleaned = await cleanGuardRuns(now);
  } catch (error) {
    outcome.degraded = true;
    console.error("permanence-tick: guard_run cleanup failed", error);
  }
  return outcome;
}

// The card_meta row FOR UPDATE: two passes (an expired lease, a manual run)
// see each other's episode, so a root has one open episode.
export async function processCard(taskId: string, now: Date) {
  const events: Event[] = [];
  const done = await db.transaction(async (tx) => {
    await tx.execute(sql.raw(`set local lock_timeout = '${CARD_LOCK_WAIT}'`));
    const [card] = await tx
      .select(CARD_FIELDS)
      .from(cardMetaTable)
      .where(eq(cardMetaTable.taskId, taskId))
      .for("update");
    if (!card) return "none";
    const episode = (await currentEpisodes(tx, [taskId])).get(taskId);
    const action = await planCard(tx, card, episode, now);
    if (action.kind === "none") return "none";
    await setHistoryActor(tx, PERMANENCE_ACTOR.id);
    events.push(...(await applyAction(tx, card, action, now)));
    return action.kind;
  });
  for (const [type, data] of events) {
    await publishEvent(type, data).catch((error: unknown) => {
      console.error(`permanence-tick: ${type} not published`, error);
    });
  }
  return done;
}

async function applyAction(
  tx: Tx,
  card: CardState,
  action: Exclude<TickAction, { kind: "none" }>,
  now: Date,
): Promise<Event[]> {
  if (action.kind === "set_due") {
    await setNextDue(tx, card.taskId, action.nextDueAt);
    return [];
  }
  const [task] = await tx
    .select({ projectId: taskTable.projectId, title: taskTable.title })
    .from(taskTable)
    .where(eq(taskTable.id, card.taskId));
  if (!task) return [];
  const root = { id: card.taskId, workspaceId: card.workspaceId, ...task };
  const rootUpdated: Event = [
    "task.updated",
    { taskId: root.id, projectId: root.projectId },
  ];
  if (action.kind === "focus_end") {
    await writeFocusSummary(tx, root, action.episode);
    await writeParams(tx, card, action.params);
    return [rootUpdated];
  }
  const created = await createEpisode(tx, {
    root,
    now,
    category: action.kind === "periodic_episode" ? "periodic" : "focus",
    dueDate: action.episodeDue,
    description:
      action.kind === "periodic_episode"
        ? `Эпизод периодического вопроса «${root.title}».`
        : `Эпизод фокуса «${root.title}». Цель: ${String(action.params.goal)}.`,
  });
  if (action.kind === "periodic_episode") {
    await setNextDue(tx, card.taskId, action.nextDueAt);
  } else {
    await writeParams(tx, card, action.params);
  }
  const { episode, relation } = created;
  return [
    [
      "task.created",
      {
        ...episode,
        taskId: episode.id,
        userId: "",
        type: "created",
        content: null,
        source: "permanence",
      },
    ],
    [
      "task-relation.created",
      { ...relation, taskId: root.id, projectId: root.projectId, userId: "" },
    ],
    rootUpdated,
  ];
}

// next_due_at is the scheduler's: no history row, no new revision of the
// card (forest-schema.ts, card_meta).
async function setNextDue(tx: Tx, taskId: string, nextDueAt: Date | null) {
  await tx
    .update(cardMetaTable)
    .set({ nextDueAt })
    .where(eq(cardMetaTable.taskId, taskId));
}

// The focus state is a field of the params: a history row under the actor
// system:permanence (Д1) and a new revision, like any category write.
async function writeParams(
  tx: Tx,
  card: CardState,
  params: Record<string, unknown>,
) {
  const parsed = parsePermanenceParams("focus", params);
  if (!parsed.ok) throw new Error(parsed.message);
  await writeCardMeta({
    taskId: card.taskId,
    workspaceId: card.workspaceId,
    patch: { permanence: "focus", permanenceParams: parsed.params },
    actorId: PERMANENCE_ACTOR.id,
    executor: tx,
  });
}
