import { and, eq } from "drizzle-orm";
import type db from "../../../database";
import { agentJournalTable } from "../../../database/forest-schema";
import {
  type Permanence,
  type PermanenceParams,
  parsePermanenceParams,
} from "../permanence-params";
import type { Episode } from "./episodes";
import { FOCUS_END_ACTION } from "./focus-summary";
import { countLinkedBugs } from "./linked-bugs";
import { nextPlanDue, nextPoint, type Schedule } from "./schedule";

type Reader = Pick<typeof db, "select" | "selectDistinct">;

const DAY_MS = 86_400_000;
// Д3: a focus episode lasts 7 days unless the params say otherwise.
export const FOCUS_EPISODE_DAYS = 7;

export type CardState = {
  taskId: string;
  workspaceId: string;
  permanence: Permanence | null;
  permanenceParams: Record<string, unknown> | null;
  nextDueAt: Date | null;
};

export type TickAction =
  | { kind: "none" }
  | { kind: "set_due"; nextDueAt: Date }
  | { kind: "periodic_episode"; nextDueAt: Date | null; episodeDue: Date }
  | {
      kind: "focus_episode";
      bugs: number;
      episodeDue: Date;
      params: PermanenceParams;
    }
  | { kind: "focus_end"; episode: Episode; params: PermanenceParams };

const NONE: TickAction = { kind: "none" };

type PeriodicParams = { interval: Schedule; from: "plan" | "close" };
type FocusParams = {
  state: "dormant" | "focus";
  trigger?: { bugs: number; days: number };
  goal?: string;
  dueAt?: string;
  episodeDays?: number;
};

// Rule 6, periodic: one open episode per root; «plan» counts from the last
// due date, «close» from the close of the last episode (the due date stays
// empty while an episode is open).
export function decidePeriodic(
  params: PeriodicParams,
  nextDueAt: Date | null,
  episode: Episode | undefined,
  now: Date,
): TickAction {
  if (episode && episode.completedAt === null) return NONE;
  const { interval, from } = params;
  if (nextDueAt === null) {
    const since =
      from === "close" && episode?.completedAt ? episode.completedAt : now;
    return { kind: "set_due", nextDueAt: nextPoint(interval, since) };
  }
  if (nextDueAt > now) return NONE;
  if (from === "close") {
    return {
      kind: "periodic_episode",
      nextDueAt: null,
      episodeDue: nextPoint(interval, now),
    };
  }
  const next = nextPlanDue(interval, nextDueAt, now);
  return { kind: "periodic_episode", nextDueAt: next, episodeDue: next };
}

// The trigger window. It starts no earlier than the close of the last
// episode: the bugs that episode took on do not open the next one at once.
export function focusWindowStart(
  trigger: { days: number },
  episode: Episode | undefined,
  now: Date,
) {
  const window = new Date(now.getTime() - trigger.days * DAY_MS);
  const lastEnd = episode?.completedAt;
  return lastEnd && lastEnd > window ? lastEnd : window;
}

// «разобрать N ошибок» with the Russian plural of the count.
export function focusGoal(bugs: number) {
  const tens = bugs % 100;
  const ones = bugs % 10;
  const word =
    tens >= 11 && tens <= 14
      ? "ошибок"
      : ones === 1
        ? "ошибку"
        : ones >= 2 && ones <= 4
          ? "ошибки"
          : "ошибок";
  return `разобрать ${bugs} ${word}`;
}

async function summarized(reader: Reader, episodeId: string) {
  const [row] = await reader
    .select({ id: agentJournalTable.id })
    .from(agentJournalTable)
    .where(
      and(
        eq(agentJournalTable.targetType, "task"),
        eq(agentJournalTable.targetId, episodeId),
        eq(agentJournalTable.action, FOCUS_END_ACTION),
      ),
    )
    .limit(1);
  return row !== undefined;
}

// Rule 6, focus: a dormant topic with a trigger and no open episode wakes up
// on N bugs in the window; a focus topic whose episode is final gets its
// summary and dozes off. A focus topic with no episode of its own (the
// owner's word) stays as it is.
async function planFocus(
  reader: Reader,
  root: { id: string; workspaceId: string },
  params: FocusParams,
  episode: Episode | undefined,
  now: Date,
): Promise<TickAction> {
  if (params.state === "focus") {
    // Only a focus episode ends the focus: a periodic one from before a
    // change of category is not this topic's episode (Control #602).
    const own = episode?.category === "focus" ? episode : undefined;
    if (!own?.completedAt || (await summarized(reader, own.id))) {
      return NONE;
    }
    const { goal: _goal, dueAt: _dueAt, ...rest } = params;
    return {
      kind: "focus_end",
      episode: own,
      params: { ...rest, state: "dormant" },
    };
  }
  if (!params.trigger || (episode && episode.completedAt === null)) return NONE;
  const bugs = await countLinkedBugs(
    reader,
    root,
    focusWindowStart(params.trigger, episode, now),
  );
  if (bugs < params.trigger.bugs) return NONE;
  const days = params.episodeDays ?? FOCUS_EPISODE_DAYS;
  const episodeDue = new Date(now.getTime() + days * DAY_MS);
  return {
    kind: "focus_episode",
    bugs,
    episodeDue,
    params: {
      ...params,
      state: "focus",
      goal: focusGoal(bugs),
      dueAt: episodeDue.toISOString(),
    },
  };
}

// What the scheduler does with one card now. Params that do not pass the
// schema (a row written around the API) leave the card alone.
export async function planCard(
  reader: Reader,
  card: CardState,
  episode: Episode | undefined,
  now: Date,
): Promise<TickAction> {
  if (card.permanence !== "periodic" && card.permanence !== "focus") {
    return NONE;
  }
  const parsed = parsePermanenceParams(card.permanence, card.permanenceParams);
  if (!parsed.ok) return NONE;
  if (card.permanence === "periodic") {
    return decidePeriodic(
      parsed.params as PeriodicParams,
      card.nextDueAt,
      episode,
      now,
    );
  }
  return planFocus(
    reader,
    { id: card.taskId, workspaceId: card.workspaceId },
    parsed.params as FocusParams,
    episode,
    now,
  );
}
