import { activityTable } from "../../../database/schema";
import { writeJournal } from "../../journal";
import type { Tx } from "../../tx";
import { PERMANENCE_ACTOR } from "../permanent-status";
import type { Episode } from "./episodes";
import {
  FOCUS_END_ACTION,
  focusSummary,
  SUMMARY_SOURCE,
} from "./focus-summary";
import { closedBugs } from "./linked-bugs";

// The summary comment in the root and the entry that marks the episode.
export async function writeFocusSummary(
  tx: Tx,
  root: { id: string; workspaceId: string },
  episode: Episode,
) {
  const content = focusSummary(episode, await closedBugs(tx, root.id, episode));
  await tx.insert(activityTable).values({
    taskId: root.id,
    type: "comment",
    content,
    externalUserName: SUMMARY_SOURCE,
    externalSource: SUMMARY_SOURCE,
  });
  await writeJournal(
    {
      workspaceId: root.workspaceId,
      actor: PERMANENCE_ACTOR,
      action: FOCUS_END_ACTION,
      targetType: "task",
      targetId: episode.id,
      outcome: "allowed",
      detail: `focus summary in ${root.id}`,
    },
    tx,
  );
}
