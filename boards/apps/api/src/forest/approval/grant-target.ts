import { and, eq } from "drizzle-orm";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import {
  labelTable,
  projectTable,
  userTable,
  workspaceTable,
} from "../../database/schema";
import { assertAssignableUser } from "../../utils/assert-assignable-user";
import { refuseMarkerForTokenCaller } from "../../utils/token-caller-text";
import { assertTaskInWorkspace } from "../task-scope";
import { GRANT_TASKS_MAX, type GrantApprovalAction } from "./approval-params";
import { grantItems } from "./grant-items";
import { projectKeyChecks, projectMoveChecks } from "./project-prechecks";

export type GrantRequest = {
  targetId: string;
  value?: string;
  label?: { name: string; color: string };
  taskIds?: string[];
  projectId?: string;
  targetWorkspaceId?: string;
  newKey?: string;
};

async function assertTasks(
  workspaceId: string,
  userId: string,
  taskIds: string[] | undefined,
): Promise<string[]> {
  const ids = [...new Set(taskIds ?? [])];
  if (ids.length === 0) {
    throw new HTTPException(400, { message: "taskIds: name the cards" });
  }
  // The request schema checks it too (TB-114); this keeps the rule next to
  // the grant for any other caller.
  if (ids.length > GRANT_TASKS_MAX) {
    throw new HTTPException(400, {
      message: `taskIds: a grant names at most ${GRANT_TASKS_MAX} cards`,
    });
  }
  for (const id of ids) await assertTaskInWorkspace(id, workspaceId, userId);
  return ids;
}

// TB-102 R-10: the request fixes exactly what the server will do on «да»;
// the same parts go into the hash (grantItems).
export async function grantApprovalTarget(
  c: Context,
  workspaceId: string,
  userId: string,
  action: GrantApprovalAction,
  body: GrantRequest,
): Promise<{
  targetType: "workspace" | "label" | "task" | "project";
  items: string[];
  params: Record<string, string>;
}> {
  if (action === "move_project" || action === "set_project_key") {
    const projectId = body.projectId ?? body.targetId;
    if (body.projectId && body.projectId !== body.targetId) {
      throw new HTTPException(400, {
        message: `${action}: projectId and targetId must name the same project`,
      });
    }
    const [project] = await db
      .select({
        id: projectTable.id,
        name: projectTable.name,
        slug: projectTable.slug,
        workspaceId: projectTable.workspaceId,
      })
      .from(projectTable)
      .where(
        and(
          eq(projectTable.id, projectId),
          eq(projectTable.workspaceId, workspaceId),
        ),
      )
      .limit(1);
    if (!project) {
      throw new HTTPException(404, {
        message: `${action}: project not found in this workspace`,
      });
    }
    if (action === "move_project") {
      if (!body.targetWorkspaceId) {
        throw new HTTPException(400, {
          message: "move_project needs targetWorkspaceId",
        });
      }
      if (body.targetWorkspaceId === workspaceId) {
        throw new HTTPException(400, {
          message: "move_project: target workspace is the current one",
        });
      }
      const [target] = await db
        .select({ id: workspaceTable.id, name: workspaceTable.name })
        .from(workspaceTable)
        .where(eq(workspaceTable.id, body.targetWorkspaceId))
        .limit(1);
      if (!target) {
        throw new HTTPException(404, {
          message: "move_project: destination workspace not found",
        });
      }
      const checks = await projectMoveChecks(project, target.id);
      const params = {
        projectId: project.id,
        targetWorkspaceId: target.id,
        targetWorkspaceName: target.name,
        projectName: project.name,
        projectKey: project.slug,
        checks: checks.join("\n").slice(0, 1200),
      };
      return {
        targetType: "project",
        items: grantItems(action, params),
        params,
      };
    }
    const newKey = body.newKey?.trim();
    if (!newKey) {
      throw new HTTPException(400, {
        message: "set_project_key needs newKey",
      });
    }
    const checks = await projectKeyChecks(project, newKey);
    const params = {
      projectId: project.id,
      newKey,
      projectName: project.name,
      projectKey: project.slug,
      checks: checks.join("\n").slice(0, 1200),
    };
    return {
      targetType: "project",
      items: grantItems(action, params),
      params,
    };
  }
  if (action === "create_label") {
    if (body.targetId !== workspaceId) {
      throw new HTTPException(400, {
        message: "create_label: targetId is the workspace id",
      });
    }
    if (!body.label) {
      throw new HTTPException(400, { message: "create_label needs label" });
    }
    // TB-180: the server creates the label from these params on «да», so a
    // marker copied from a masked read would be stored as the name (TB-144).
    refuseMarkerForTokenCaller(
      c,
      body.label.name,
      "To put a workspace label on cards, ask for attach_label with the label id (GET /label/workspace/{workspaceId} lists them).",
    );
    const ids = await assertTasks(workspaceId, userId, body.taskIds);
    const params = { ...body.label, taskIds: ids.join(",") };
    return {
      targetType: "workspace",
      items: grantItems(action, params),
      params,
    };
  }

  if (action === "attach_label") {
    const label = await db.query.labelTable.findFirst({
      where: eq(labelTable.id, body.targetId),
    });
    if (!label || label.workspaceId !== workspaceId || label.taskId !== null) {
      throw new HTTPException(404, {
        message: "attach_label: targetId is a workspace label id",
      });
    }
    if (label.deletionStartedAt) {
      throw new HTTPException(409, { message: "This label is being deleted" });
    }
    const ids = await assertTasks(workspaceId, userId, body.taskIds);
    const params = { labelName: label.name, taskIds: ids.join(",") };
    return { targetType: "label", items: grantItems(action, params), params };
  }

  if (!body.value) {
    throw new HTTPException(400, {
      message: "set_assignee needs value: the user id",
    });
  }
  const task = await assertTaskInWorkspace(body.targetId, workspaceId, userId);
  await assertAssignableUser(body.value, workspaceId, task.projectId);
  const [user] = await db
    .select({ name: userTable.name })
    .from(userTable)
    .where(eq(userTable.id, body.value))
    .limit(1);
  const params = { userId: body.value, userName: user?.name ?? body.value };
  return { targetType: "task", items: grantItems(action, params), params };
}
