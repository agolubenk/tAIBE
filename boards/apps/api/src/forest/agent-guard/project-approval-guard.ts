import { eq } from "drizzle-orm";
import type { Context, Next } from "hono";
import db from "../../database";
import { ownerApprovalTable } from "../../database/forest-schema";
import { resolveForestActor } from "../actor";
import { ForestError } from "../forest-error";
import { writeJournal } from "../journal";
import { readAgentHeaders } from "./agent-headers";
import { answeredApproval } from "./answered-approval";
import { projectWorkspace } from "./load-task";

// TB-327 R-5: an agent gets no right to change or move a project, with an
// approvalId too — the server applied the owner's «да» itself. The header
// only tells the agent what became of its request; the write never runs.
export async function agentProjectApprovalGuard(c: Context, next: Next) {
  if (c.req.method !== "PUT") return next();
  const parts = c.req.path.split("/").filter(Boolean);
  const segments = parts.slice(parts.indexOf("project") + 1);
  const [projectId, tail] = segments;
  const move = segments.length === 2 && tail === "move";
  const update = segments.length === 1;
  if (!projectId || !(move || update)) return next();
  const actor = resolveForestActor(c);
  if (actor.kind !== "agent") return next();
  const headers = readAgentHeaders(c);
  if (!headers.approvalId) return next();
  const workspaceId = await projectWorkspace(projectId);
  if (!workspaceId) return next();
  const body = (await c.req.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  const action = move ? "move_project" : "set_project_key";
  const covered = move ? body?.workspaceId : body?.slug;
  const items =
    typeof covered === "string" && covered
      ? [
          `project:${projectId}`,
          move ? `workspace:${covered}` : `key:${covered}`,
        ]
      : null;
  if (!items) {
    throw new ForestError(
      "approval_mismatch",
      `${action}: the body names no ${move ? "workspaceId" : "slug"} the approval could cover`,
    );
  }
  // After a move the project sits in the destination workspace while its
  // approval row stays in the source one.
  const [row] = await db
    .select({ workspaceId: ownerApprovalTable.workspaceId })
    .from(ownerApprovalTable)
    .where(eq(ownerApprovalTable.id, headers.approvalId))
    .limit(1);
  const answered = await answeredApproval({
    approvalId: headers.approvalId,
    workspaceId: row?.workspaceId ?? workspaceId,
    action,
    targetId: projectId,
    items,
  });
  if (answered.kind === "refused") {
    await writeJournal({
      workspaceId,
      actor,
      action,
      targetType: "project",
      targetId: projectId,
      outcome: "denied",
      detail: answered.error.message,
    });
    throw answered.error;
  }
  // R-5: already applied by the server — answer 200 and write nothing.
  const appliedAt = answered.appliedAt?.toISOString() ?? null;
  await writeJournal({
    workspaceId,
    actor,
    action,
    targetType: "project",
    targetId: projectId,
    outcome: "allowed",
    detail: `approval ${answered.approvalId} already applied by the server at ${appliedAt ?? "?"}; nothing written`,
  });
  return c.json(
    {
      alreadyApplied: true,
      approvalId: answered.approvalId,
      appliedAt,
      message: `уже применено сервером в ${appliedAt ?? "?"}`,
    },
    200,
  );
}
