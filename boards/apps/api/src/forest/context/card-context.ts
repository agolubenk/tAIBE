import { HTTPException } from "hono/http-exception";
import getTaskRelations from "../../task-relation/controllers/get-task-relations";
import { loadCardMeta, toCardMeta } from "../card/card-meta";
import {
  CONTEXT_LIMITS,
  type ContextSection,
  capSection,
  toContextRelations,
} from "./context-sections";
import { fitKnownIssues } from "./known-issues";
import { loadContextTask } from "./load-context-task";
import {
  loadContextComments,
  loadContextHistory,
} from "./load-context-threads";
import {
  loadContextApprovals,
  loadContextLease,
  loadContextWorkState,
} from "./load-context-work";
import { loadKnownIssues } from "./load-known-issues";

// One read to pick up a card (R-031): the task, its fields, who holds it,
// open «да» requests, links, the latest comments and edits, and the known
// issues of its tree and sector (TB-45 rule 9). The route has
// already checked the card belongs to the workspace and the caller sees it;
// linked cards from projects the caller cannot see are left out.
export async function buildCardContext(
  taskId: string,
  workspaceId: string,
  userId: string,
) {
  const now = new Date();
  const [
    task,
    meta,
    lease,
    approvals,
    relations,
    comments,
    history,
    workState,
    knownIssues,
  ] = await Promise.all([
    loadContextTask(taskId),
    loadCardMeta(taskId),
    loadContextLease(taskId, workspaceId, now),
    loadContextApprovals(
      workspaceId,
      taskId,
      now,
      CONTEXT_LIMITS.approvals + 1,
    ),
    getTaskRelations(taskId, workspaceId, userId),
    loadContextComments(taskId, CONTEXT_LIMITS.comments + 1),
    loadContextHistory(taskId, CONTEXT_LIMITS.history + 1),
    loadContextWorkState(taskId, CONTEXT_LIMITS.workState + 1),
    // An extra section (rule 9): its failure leaves it empty and marked cut,
    // the rest of the pack still answers.
    loadKnownIssues(taskId, workspaceId, userId).catch((error: unknown) => {
      console.error("card context: known issues not read", error);
      return null;
    }),
  ]);
  if (!task) throw new HTTPException(404, { message: "Task not found" });

  const sections = {
    approvals: capSection(approvals, "approvals"),
    relations: capSection(toContextRelations(taskId, relations), "relations"),
    comments: capSection(comments, "comments"),
    history: capSection(history, "history"),
    workState: capSection(workState, "workState"),
    knownIssues: knownIssues
      ? fitKnownIssues(knownIssues)
      : { items: [], cut: true },
  };
  const truncated = (Object.keys(sections) as ContextSection[]).filter(
    (section) => sections[section].cut,
  );
  const { taskId: _, ...fields } = toCardMeta(taskId, meta);

  return {
    ...task,
    meta: fields,
    lease,
    approvals: sections.approvals.items,
    relations: sections.relations.items,
    comments: sections.comments.items,
    history: sections.history.items,
    knownIssues: sections.knownIssues.items,
    workState: sections.workState.items,
    truncated,
  };
}
