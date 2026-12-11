import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type db from "../../../database";
import { agentJournalTable } from "../../../database/forest-schema";
import { taskRelationTable, taskTable } from "../../../database/schema";
import { insertChildCard } from "../../card/insert-child-card";
import { writeJournal } from "../../journal";
import type { Tx } from "../../tx";
import { PERMANENCE_ACTOR } from "../permanent-status";
import { EPISODE_ACTION } from "../episode-action";

export { EPISODE_ACTION };

type Reader = Pick<typeof db, "select" | "selectDistinctOn">;

export type Episode = {
  id: string;
  title: string;
  createdAt: Date;
  // Empty outside a final column (the task_completed_at trigger).
  completedAt: Date | null;
  // The category the episode opened under; a root can change category, and
  // an episode of the old one is not the new one's (Control #602).
  category: "periodic" | "focus" | null;
};

// createEpisode writes «<category> episode of <root>» to the journal.
export function episodeCategory(detail: string | null): Episode["category"] {
  const word = detail?.split(" ", 1)[0];
  return word === "periodic" || word === "focus" ? word : null;
}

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
      detail: agentJournalTable.detail,
    })
    .from(taskRelationTable)
    .innerJoin(taskTable, eq(taskTable.id, taskRelationTable.targetTaskId))
    // One journal row per episode (createEpisode); DISTINCT ON keeps one row
    // per root even if a second row appears.
    .innerJoin(
      agentJournalTable,
      and(
        eq(agentJournalTable.targetType, "task"),
        eq(agentJournalTable.targetId, taskTable.id),
        eq(agentJournalTable.action, EPISODE_ACTION),
      ),
    )
    .where(
      and(
        inArray(taskRelationTable.sourceTaskId, rootIds),
        eq(taskRelationTable.relationType, "subtask"),
      ),
    )
    .orderBy(
      taskRelationTable.sourceTaskId,
      sql`${taskTable.completedAt} IS NULL DESC`,
      desc(taskTable.createdAt),
    );
  for (const { rootId, detail, ...episode } of rows) {
    episodes.set(rootId, { ...episode, category: episodeCategory(detail) });
  }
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
  const { task: episode, relation } = await insertChildCard(tx, {
    parent: root,
    title: `${root.title} — ${input.now.toISOString().slice(0, 10)}`,
    description: input.description,
    dueDate: input.dueDate,
  });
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
