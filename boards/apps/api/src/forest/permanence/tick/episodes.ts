import { and, desc, eq, exists, inArray, sql } from "drizzle-orm";
import type db from "../../../database";
import { agentJournalTable } from "../../../database/forest-schema";
import {
  columnTable,
  taskRelationTable,
  taskTable,
} from "../../../database/schema";
import { claimTaskNumber } from "../../../task/controllers/claim-task-numbers";
import { nextTaskPosition } from "../../../task/controllers/next-task-position";
import { writeJournal } from "../../journal";
import type { Tx } from "../../tx";
import { PERMANENCE_ACTOR } from "../permanent-status";

// Each episode the scheduler creates has this journal entry (rule 6). The
// entry also tells an episode from other subtasks of the root: a focus root
// has bug subtasks, and a person can add any subtask to a root.
export const EPISODE_ACTION = "permanence.episode";
const START_STATUS = "to-do";

type Reader = Pick<typeof db, "select" | "selectDistinctOn">;

export type Episode = {
  id: string;
  title: string;
  createdAt: Date;
  // Empty outside a final column (the task_completed_at trigger).
  completedAt: Date | null;
};

// The current episode of each root: an open one if there is one, else the
// newest. Episodes open only when none is open, so a root has at most one
// open episode unless a person moves a closed one back.
export async function currentEpisodes(executor: Reader, rootIds: string[]) {
  const episodes = new Map<string, Episode>();
  if (rootIds.length === 0) return episodes;
  const rows = await executor
    .selectDistinctOn([taskRelationTable.sourceTaskId], {
      rootId: taskRelationTable.sourceTaskId,
      id: taskTable.id,
      title: taskTable.title,
      createdAt: taskTable.createdAt,
      completedAt: taskTable.completedAt,
    })
    .from(taskRelationTable)
    .innerJoin(taskTable, eq(taskTable.id, taskRelationTable.targetTaskId))
    .where(
      and(
        inArray(taskRelationTable.sourceTaskId, rootIds),
        eq(taskRelationTable.relationType, "subtask"),
        exists(
          executor
            .select({ one: sql`1` })
            .from(agentJournalTable)
            .where(
              and(
                eq(agentJournalTable.targetType, "task"),
                eq(agentJournalTable.targetId, taskTable.id),
                eq(agentJournalTable.action, EPISODE_ACTION),
              ),
            ),
        ),
      ),
    )
    .orderBy(
      taskRelationTable.sourceTaskId,
      sql`${taskTable.completedAt} IS NULL DESC`,
      desc(taskTable.createdAt),
    );
  for (const { rootId, ...episode } of rows) episodes.set(rootId, episode);
  return episodes;
}

export type EpisodeRoot = {
  id: string;
  workspaceId: string;
  projectId: string;
  title: string;
};

// An episode: an ordinary card in «к работе» of the root's project, a
// subtask of the root, with no category («Модель»). The caller holds the
// card_meta row of the root for update.
export async function createEpisode(
  tx: Tx,
  input: {
    root: EpisodeRoot;
    now: Date;
    description: string;
    dueDate: Date | null;
    category: "periodic" | "focus";
  },
) {
  const { root } = input;
  const [column] = await tx
    .select({ id: columnTable.id })
    .from(columnTable)
    .where(
      and(
        eq(columnTable.projectId, root.projectId),
        eq(columnTable.slug, START_STATUS),
      ),
    )
    .limit(1);
  const number = await claimTaskNumber(root.projectId, tx);
  const position = await nextTaskPosition(
    tx,
    root.projectId,
    START_STATUS,
    column?.id ?? null,
  );
  const [episode] = await tx
    .insert(taskTable)
    .values({
      projectId: root.projectId,
      title: `${root.title} — ${input.now.toISOString().slice(0, 10)}`,
      description: input.description,
      status: START_STATUS,
      columnId: column?.id ?? null,
      priority: "no-priority",
      dueDate: input.dueDate,
      number,
      position,
    })
    .returning();
  if (!episode) throw new Error("episode insert returned nothing");
  const [relation] = await tx
    .insert(taskRelationTable)
    .values({
      sourceTaskId: root.id,
      targetTaskId: episode.id,
      relationType: "subtask",
    })
    .returning();
  if (!relation) throw new Error("episode relation insert returned nothing");
  await writeJournal(
    {
      workspaceId: root.workspaceId,
      actor: PERMANENCE_ACTOR,
      action: EPISODE_ACTION,
      targetType: "task",
      targetId: episode.id,
      outcome: "allowed",
      detail: `${input.category} episode of ${root.id}`,
    },
    tx,
  );
  return { episode, relation };
}
