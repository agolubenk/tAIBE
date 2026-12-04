import { and, countDistinct, eq, gte, inArray, lte, or } from "drizzle-orm";
import type db from "../../../database";
import { cardMetaTable } from "../../../database/forest-schema";
import { taskRelationTable, taskTable } from "../../../database/schema";
import type { Episode } from "./episodes";

type Reader = Pick<typeof db, "select" | "selectDistinct">;

// The bugs of a focus root (rule 6): cards of kind bug that are its subtasks
// or are related to it (related has no direction). With an episode, also the
// bug subtasks of the episode.
function linkedTo(rootId: string, episodeId?: string) {
  const ends = [
    eq(taskRelationTable.sourceTaskId, rootId),
    eq(taskRelationTable.targetTaskId, rootId),
  ];
  const links = [
    and(
      eq(taskRelationTable.sourceTaskId, rootId),
      inArray(taskRelationTable.relationType, ["subtask", "related"]),
      eq(taskTable.id, taskRelationTable.targetTaskId),
    ),
    and(
      eq(taskRelationTable.targetTaskId, rootId),
      eq(taskRelationTable.relationType, "related"),
      eq(taskTable.id, taskRelationTable.sourceTaskId),
    ),
  ];
  if (episodeId) {
    ends.push(eq(taskRelationTable.sourceTaskId, episodeId));
    links.push(
      and(
        eq(taskRelationTable.sourceTaskId, episodeId),
        eq(taskRelationTable.relationType, "subtask"),
        eq(taskTable.id, taskRelationTable.targetTaskId),
      ),
    );
  }
  return { ends: or(...ends), links: or(...links) };
}

// A relation does not check the workspace of its ends: a bug counts only if
// its card_meta is in the root's workspace.
const isBug = (workspaceId: string) =>
  and(
    eq(cardMetaTable.taskId, taskTable.id),
    eq(cardMetaTable.kind, "bug"),
    eq(cardMetaTable.workspaceId, workspaceId),
  );

// The trigger «N bugs in D days»: the bugs of the root created since `since`.
export async function countLinkedBugs(
  reader: Reader,
  root: { id: string; workspaceId: string },
  since: Date,
) {
  const { ends, links } = linkedTo(root.id);
  const [row] = await reader
    .select({ total: countDistinct(taskTable.id) })
    .from(taskRelationTable)
    .innerJoin(taskTable, links)
    .innerJoin(cardMetaTable, isBug(root.workspaceId))
    .where(and(ends, gte(taskTable.createdAt, since)));
  return row?.total ?? 0;
}

export const SUMMARY_BUG_LIMIT = 20;

export type ClosedBug = {
  id: string;
  number: number | null;
  title: string;
  completedAt: Date | null;
};

// The bugs the episode closed: closed between its start and its close. One
// more than the limit tells the summary that the list goes on.
export async function closedBugs(
  reader: Reader,
  root: { id: string; workspaceId: string },
  episode: Episode,
): Promise<ClosedBug[]> {
  if (!episode.completedAt) return [];
  const { ends, links } = linkedTo(root.id, episode.id);
  return reader
    .selectDistinct({
      id: taskTable.id,
      number: taskTable.number,
      title: taskTable.title,
      completedAt: taskTable.completedAt,
    })
    .from(taskRelationTable)
    .innerJoin(taskTable, links)
    .innerJoin(cardMetaTable, isBug(root.workspaceId))
    .where(
      and(
        ends,
        gte(taskTable.completedAt, episode.createdAt),
        lte(taskTable.completedAt, episode.completedAt),
      ),
    )
    .orderBy(taskTable.completedAt, taskTable.id)
    .limit(SUMMARY_BUG_LIMIT + 1);
}
