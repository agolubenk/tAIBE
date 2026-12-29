import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import db from "../../database";
import {
  agentJournalTable,
  agentProfileTable,
  ownerApprovalTable,
  treeOriginTable,
} from "../../database/forest-schema";
import {
  apikeyTable,
  commentTable,
  projectTable,
  taskTable,
  userTable,
} from "../../database/schema";
import { AGENT_CREATE_ACTION } from "../agent-guard/agent-authored";
import { actorMatches, inPeriod, type Period } from "./actor-edits";
import type { ActorRef } from "./actor-ref";

// R-023 S43-1 (TB-43): what else the actor left in the workspace. The plan
// lists it; the rollback changes only the pending approvals.

// Lists in the plan stop here; the total says how many there are.
export const TRACE_MAX = 200;

// off: the actor cannot write any more. unchecked: a bearer session, which
// this server cannot revoke by id (rule 3: a warning in the plan).
export type ActorStatus = "active" | "off" | "unchecked";

export async function actorStatus(ref: ActorRef): Promise<ActorStatus> {
  if (ref.kind === "bearer") return "unchecked";
  if (ref.kind === "key") {
    const [key] = await db
      .select({ enabled: apikeyTable.enabled })
      .from(apikeyTable)
      .where(eq(apikeyTable.id, ref.id))
      .limit(1);
    return key && key.enabled !== false ? "active" : "off";
  }
  const [agent] = await db
    .select({ disabledAt: agentProfileTable.disabledAt, userId: userTable.id })
    .from(userTable)
    .leftJoin(agentProfileTable, eq(agentProfileTable.userId, userTable.id))
    .where(eq(userTable.id, ref.id))
    .limit(1);
  // A deleted user writes nothing; a user without a disabled profile may.
  if (!agent) return "off";
  return agent.disabledAt ? "off" : "active";
}

// The name the journal gave the actor last (agent name or session label), so
// the owner does not read raw key: and bearer: ids.
export async function actorName(
  workspaceId: string,
  ref: ActorRef,
): Promise<string> {
  const [row] = await db
    .select({ name: agentJournalTable.actorName })
    .from(agentJournalTable)
    .where(
      and(
        eq(agentJournalTable.workspaceId, workspaceId),
        actorMatches(agentJournalTable.actorId, ref),
      ),
    )
    .orderBy(desc(agentJournalTable.createdAt))
    .limit(1);
  return row?.name ?? ref.base;
}

export type Capped<T> = { items: T[]; total: number };

function capped<T>(items: T[]): Capped<T> {
  return { items: items.slice(0, TRACE_MAX), total: items.length };
}

// Cards the actor created: task.create journals the card, grow_forest the
// project whose trees carry a tree_origin row (F-43-1: listed, not deleted).
export async function createdCards(
  workspaceId: string,
  ref: ActorRef,
  period: Period,
): Promise<Capped<string>> {
  const entries = await db
    .select({
      action: agentJournalTable.action,
      targetType: agentJournalTable.targetType,
      targetId: agentJournalTable.targetId,
    })
    .from(agentJournalTable)
    .where(
      and(
        eq(agentJournalTable.workspaceId, workspaceId),
        actorMatches(agentJournalTable.actorId, ref),
        inPeriod(agentJournalTable.createdAt, period),
        eq(agentJournalTable.outcome, "allowed"),
        inArray(agentJournalTable.action, [AGENT_CREATE_ACTION, "grow_forest"]),
      ),
    )
    .orderBy(asc(agentJournalTable.createdAt));
  const ids = new Set<string>();
  const grown: string[] = [];
  for (const entry of entries) {
    if (entry.action === AGENT_CREATE_ACTION && entry.targetType === "task") {
      ids.add(entry.targetId);
    } else if (entry.action === "grow_forest") {
      grown.push(entry.targetId);
    }
  }
  if (grown.length > 0) {
    const trees = await db
      .select({ id: taskTable.id })
      .from(taskTable)
      .innerJoin(treeOriginTable, eq(treeOriginTable.taskId, taskTable.id))
      .where(inArray(taskTable.projectId, grown))
      .orderBy(asc(taskTable.number));
    for (const tree of trees) ids.add(tree.id);
  }
  return capped([...ids]);
}

export type ActorComment = { id: string; taskId: string; createdAt: Date };

// Comments carry the user, not the key: only an agent user has them.
export async function actorComments(
  workspaceId: string,
  ref: ActorRef,
  period: Period,
): Promise<Capped<ActorComment>> {
  if (ref.kind !== "agent") return { items: [], total: 0 };
  const where = and(
    eq(commentTable.userId, ref.id),
    eq(projectTable.workspaceId, workspaceId),
    inPeriod(commentTable.createdAt, period),
  );
  const [items, [count]] = await Promise.all([
    db
      .select({
        id: commentTable.id,
        taskId: commentTable.taskId,
        createdAt: commentTable.createdAt,
      })
      .from(commentTable)
      .innerJoin(taskTable, eq(taskTable.id, commentTable.taskId))
      .innerJoin(projectTable, eq(projectTable.id, taskTable.projectId))
      .where(where)
      .orderBy(desc(commentTable.createdAt))
      .limit(TRACE_MAX),
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(commentTable)
      .innerJoin(taskTable, eq(taskTable.id, commentTable.taskId))
      .innerJoin(projectTable, eq(projectTable.id, taskTable.projectId))
      .where(where),
  ]);
  return { items, total: count?.total ?? 0 };
}

// Assumption Д3: the actor's open requests for the owner's «да» in the period.
export async function pendingApprovals(
  workspaceId: string,
  ref: ActorRef,
  period: Period,
): Promise<string[]> {
  const rows = await db
    .select({ id: ownerApprovalTable.id })
    .from(ownerApprovalTable)
    .where(
      and(
        eq(ownerApprovalTable.workspaceId, workspaceId),
        eq(ownerApprovalTable.status, "pending"),
        actorMatches(ownerApprovalTable.requestedById, ref),
        inPeriod(ownerApprovalTable.createdAt, period),
      ),
    )
    .orderBy(asc(ownerApprovalTable.createdAt));
  return rows.map((row) => row.id);
}
