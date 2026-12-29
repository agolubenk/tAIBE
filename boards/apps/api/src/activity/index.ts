import { HTTPException } from "hono/http-exception";
import { subscribeToEvent } from "../events";
import {
  apiRouter,
  createRoute,
  errorResponse,
  jsonResponse,
} from "../openapi";
import { requireWorkspacePermission } from "../utils/require-workspace-permission";
import {
  maskForTokenCaller,
  restoreForTokenCaller,
} from "../utils/token-caller-text";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import { type AuthorKind, authorMark, writerKind } from "../forest/author-kind";
import createActivity from "./controllers/create-activity";
import { dialogMarkFor, markOpenDialogs } from "../forest/dialog/dialog-store";
import createComment from "./controllers/create-comment";
import deleteComment from "./controllers/delete-comment";
import getActivities from "./controllers/get-activities";
import getWorkspaceActivities from "./controllers/get-workspace-activities";
import updateComment from "./controllers/update-comment";
import {
  activityListSchema,
  activitySchema,
  workspaceActivityListSchema,
} from "./response";
import {
  activitiesQuery,
  createActivityBody,
  createCommentBody,
  deleteCommentBody,
  taskIdParam,
  updateCommentBody,
  workspaceIdParam,
} from "./schema";
import { storedCommentContent } from "./stored-comment-content";

const getWorkspaceActivitiesRoute = createRoute({
  method: "get",
  operationId: "getWorkspaceActivities",
  path: "/workspace/{workspaceId}",
  tags: ["Activity"],
  summary: "Get recent workspace activity",
  description:
    "Get the 20 most recent task events across a workspace's active projects from the last 30 days, newest first. Each event carries a short plain-text excerpt instead of its full content.",
  middleware: [
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ project: ["read"], task: ["read"] }),
  ] as const,
  request: { params: workspaceIdParam },
  responses: {
    200: jsonResponse(
      "Recent activity in the workspace",
      workspaceActivityListSchema,
    ),
    403: errorResponse("Missing project:read or task:read permission"),
    404: errorResponse("Workspace not found"),
  },
});

const getActivitiesRoute = createRoute({
  method: "get",
  operationId: "getActivities",
  path: "/{taskId}",
  tags: ["Activity"],
  summary: "Get task activity",
  description:
    "Get a task's activity feed, newest first: comments alongside system events such as status and assignee changes. Set limit to request a bounded preview; omit it for the full feed.",
  middleware: [
    workspaceAccess.fromTaskId(),
    requireWorkspacePermission({ task: ["read"] }),
  ] as const,
  request: { params: taskIdParam, query: activitiesQuery },
  responses: {
    200: jsonResponse("List of activities for the task", activityListSchema),
    403: errorResponse("No access to the project, or missing read permission"),
    404: errorResponse("Task not found"),
  },
});

// TB-29. Status and move events date a card (completed_at, cycle time) and
// are written by the server when the task changes; a client-made one would
// forge that history.
const SERVER_WRITTEN_TYPES: ReadonlySet<string> = new Set([
  "status_changed",
  "moved",
]);

const createActivityRoute = createRoute({
  method: "post",
  operationId: "createActivity",
  path: "/create",
  tags: ["Activity"],
  summary: "Create activity",
  description:
    "Record a system-generated event on a task. Most events are written by the server itself; this exists for importers and integrations.",
  middleware: [
    workspaceAccess.fromTaskId(),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createActivityBody } },
    },
  },
  responses: {
    200: jsonResponse("The created activity", activitySchema),
    400: errorResponse(
      "Invalid body, a comment (use the comment endpoint), or a status_changed or moved event, which only the server writes",
    ),
    403: errorResponse(
      "No access to the project, or missing task:update permission",
    ),
    404: errorResponse("Task not found"),
  },
});

const createCommentRoute = createRoute({
  method: "post",
  operationId: "createComment",
  path: "/comment",
  tags: ["Activity"],
  summary: "Create comment",
  description:
    "Add a comment to a task. Equivalent to POST /comment/{taskId}, kept for the activity-feed client. Send Idempotency-Key to make a retry safe: the same key returns the first comment instead of a second one.",
  middleware: [
    workspaceAccess.fromTaskId(),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createCommentBody } },
    },
  },
  responses: {
    200: jsonResponse("The created comment", activitySchema),
    400: errorResponse("Invalid body"),
    403: errorResponse(
      "No access to the project, or missing task:update permission",
    ),
    404: errorResponse("Task not found"),
    409: errorResponse(
      "Idempotency-Key was already used with a different comment",
    ),
  },
});

const updateCommentRoute = createRoute({
  method: "put",
  operationId: "updateComment",
  path: "/comment",
  tags: ["Activity"],
  summary: "Update comment",
  description: "Edit a comment. Only the comment's author may do this.",
  middleware: [
    workspaceAccess.fromActivity("activityId"),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: updateCommentBody } },
    },
  },
  responses: {
    200: jsonResponse("The updated comment", activitySchema),
    400: errorResponse("Invalid body"),
    403: errorResponse(
      "Not the author, no access to the project, or missing task:update permission",
    ),
    404: errorResponse("Activity or comment not found"),
    409: errorResponse(
      "A caller with a token sent [REDACTED:kind] markers that do not match the stored values; keep the markers in place",
    ),
  },
});

const deleteCommentRoute = createRoute({
  method: "delete",
  operationId: "deleteComment",
  path: "/comment",
  tags: ["Activity"],
  summary: "Delete comment",
  description: "Delete a comment. Only the comment's author may do this.",
  middleware: [
    workspaceAccess.fromActivity("activityId"),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: deleteCommentBody } },
    },
  },
  responses: {
    200: jsonResponse("The deleted comment", activitySchema),
    400: errorResponse("Invalid body"),
    403: errorResponse(
      "Not the author, no access to the project, or missing task:update permission",
    ),
    404: errorResponse("Activity or comment not found"),
  },
});

const activity = apiRouter()
  .openapi(getWorkspaceActivitiesRoute, async (c) =>
    c.json(
      maskForTokenCaller(
        c,
        await getWorkspaceActivities(
          c.req.valid("param").workspaceId,
          c.get("userId"),
        ),
      ),
      200,
    ),
  )
  .openapi(getActivitiesRoute, async (c) => {
    const { taskId } = c.req.valid("param");
    const activities = await getActivities(
      taskId,
      c.get("userId"),
      c.req.valid("query").limit,
    );
    return c.json(
      maskForTokenCaller(c, await markOpenDialogs(taskId, activities)),
      200,
    );
  })
  .openapi(createActivityRoute, async (c) => {
    const { taskId, message, type, eventData } = c.req.valid("json");
    if (type === "comment") {
      throw new HTTPException(400, {
        message: "Use the comment endpoint to create comments",
      });
    }
    if (SERVER_WRITTEN_TYPES.has(type)) {
      throw new HTTPException(400, {
        message: `activity_server_only: the server writes ${type} when the task changes; change the task instead`,
      });
    }
    return c.json(
      maskForTokenCaller(
        c,
        // TB-83: the writer's kind is stamped, never taken from the body.
        await createActivity(taskId, type, c.get("userId"), message, {
          ...eventData,
          ...authorMark(writerKind(c)),
        }),
      ),
      200,
    );
  })
  .openapi(createCommentRoute, async (c) => {
    const { taskId, comment } = c.req.valid("json");
    const dialog = await dialogMarkFor(c, taskId);
    return c.json(
      maskForTokenCaller(
        c,
        await createComment(
          taskId,
          c.get("userId"),
          comment,
          undefined,
          writerKind(c),
          dialog,
          c.req.header("idempotency-key"),
        ),
      ),
      200,
    );
  })
  .openapi(updateCommentRoute, async (c) => {
    const { activityId, comment } = c.req.valid("json");
    const restored = await restoreForTokenCaller(c, comment, () =>
      storedCommentContent(activityId),
    );
    return c.json(
      maskForTokenCaller(
        c,
        await updateComment(
          c.get("userId"),
          activityId,
          restored,
          writerKind(c),
        ),
      ),
      200,
    );
  })
  .openapi(deleteCommentRoute, async (c) =>
    c.json(
      maskForTokenCaller(
        c,
        await deleteComment(c.get("userId"), c.req.valid("json").activityId),
      ),
      200,
    ),
  );

subscribeToEvent<{
  taskId: string;
  currentUserId: string;
  type: string;
  content: string | null;
  author?: AuthorKind;
}>("task.created", async (data) => {
  if (!data.currentUserId || !data.taskId || !data.type) {
    return;
  }
  await createActivity(
    data.taskId,
    data.type,
    data.currentUserId,
    null,
    authorMark(data.author),
  );
});

subscribeToEvent<{
  taskId: string;
  userId: string;
  type: string;
  content: string;
  fromProjectId: string;
  fromProjectName: string;
  toProjectId: string;
  toProjectName: string;
  oldStatus: string;
  newStatus: string;
}>("task.moved", async (data) => {
  const {
    fromProjectId,
    fromProjectName,
    toProjectId,
    toProjectName,
    oldStatus,
    newStatus,
  } = data;

  await createActivity(data.taskId, data.type, data.userId, null, {
    fromProjectId,
    fromProjectName,
    toProjectId,
    toProjectName,
    oldStatus,
    newStatus,
  });
});

subscribeToEvent<{
  taskId: string;
  userId: string;
  oldStatus: string;
  newStatus: string;
  title: string;
  assigneeId?: string;
  type: string;
}>("task.status_changed", async (data) => {
  await createActivity(data.taskId, data.type, data.userId, null, {
    oldStatus: data.oldStatus,
    newStatus: data.newStatus,
  });
});

subscribeToEvent<{
  taskId: string;
  userId: string;
  oldPriority: string;
  newPriority: string;
  title: string;
  type: string;
}>("task.priority_changed", async (data) => {
  await createActivity(data.taskId, data.type, data.userId, null, {
    oldPriority: data.oldPriority,
    newPriority: data.newPriority,
  });
});

subscribeToEvent<{
  taskId: string;
  userId: string;
  title: string;
  type: string;
}>("task.unassigned", async (data) => {
  await createActivity(data.taskId, data.type, data.userId, null, {});
});

subscribeToEvent<{
  taskId: string;
  userId: string;
  oldAssignee: string | null;
  newAssignee: string;
  newAssigneeId: string;
  title: string;
  type: string;
}>("task.assignee_changed", async (data) => {
  await createActivity(data.taskId, data.type, data.userId, null, {
    newAssigneeId: data.newAssigneeId,
    newAssignee: data.newAssignee,
    isSelfAssigned: data.userId === data.newAssigneeId,
  });
});

subscribeToEvent<{
  taskId: string;
  userId: string;
  oldDueDate: Date | null;
  newDueDate: Date;
  title: string;
  type: string;
}>("task.due_date_changed", async (data) => {
  await createActivity(data.taskId, data.type, data.userId, null, {
    oldDueDate:
      data.oldDueDate instanceof Date
        ? data.oldDueDate.toISOString()
        : data.oldDueDate,
    newDueDate:
      data.newDueDate instanceof Date
        ? data.newDueDate.toISOString()
        : data.newDueDate,
  });
});

export default activity;
