import { HTTPException } from "hono/http-exception";
import { activitySchema } from "../activity/response";
import { storedCommentContent } from "../activity/stored-comment-content";
import {
  apiRouter,
  createRoute,
  errorResponse,
  jsonResponse,
} from "../openapi";
import {
  hasWorkspacePermission,
  requireWorkspacePermission,
} from "../utils/require-workspace-permission";
import {
  maskForTokenCaller,
  restoreForTokenCaller,
} from "../utils/token-caller-text";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import { dialogMarkFor } from "../forest/dialog/dialog-store";
import { writerKind } from "../forest/author-kind";
import createComment from "./controllers/create-comment";
import deleteComment from "./controllers/delete-comment";
import getComments from "./controllers/get-comments";
import updateComment from "./controllers/update-comment";
import { commentListSchema } from "./response";
import {
  commentParam,
  createCommentBody,
  taskIdParam,
  updateCommentBody,
} from "./schema";

const getTaskCommentsRoute = createRoute({
  method: "get",
  operationId: "getTaskComments",
  path: "/{taskId}",
  tags: ["Comments"],
  summary: "Get task comments",
  description:
    "Get every comment on a task, oldest first, each with its author's name and avatar.",
  middleware: [
    workspaceAccess.fromTaskId(),
    requireWorkspacePermission({ task: ["read"] }),
  ] as const,
  request: { params: taskIdParam },
  responses: {
    200: jsonResponse("List of comments for the task", commentListSchema),
    403: errorResponse("No access to the project, or missing read permission"),
    404: errorResponse("Task not found"),
  },
});

const createTaskCommentRoute = createRoute({
  method: "post",
  operationId: "createTaskComment",
  path: "/{taskId}",
  tags: ["Comments"],
  summary: "Create task comment",
  description:
    "Add a comment to a task. Mentions in the content notify the mentioned users, and the assignee is notified too. Returns the stored activity row, which carries no author object -- read the list route for that. Send Idempotency-Key to make a retry safe: the same key returns the first comment instead of a second one.",
  middleware: [
    workspaceAccess.fromTaskId(),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: {
    params: taskIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: createCommentBody } },
    },
  },
  responses: {
    200: jsonResponse("The created comment", activitySchema),
    400: errorResponse("Invalid body"),
    403: errorResponse(
      "No access to the project, missing task:update permission, or external attribution without workspace:manage_settings",
    ),
    404: errorResponse("Task not found"),
    409: errorResponse(
      "Idempotency-Key was already used with a different comment",
    ),
  },
});

const updateTaskCommentRoute = createRoute({
  method: "put",
  operationId: "updateTaskComment",
  path: "/{id}",
  tags: ["Comments"],
  summary: "Update task comment",
  description: "Edit a comment. Only the comment's author may do this.",
  middleware: [
    workspaceAccess.fromComment(),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: {
    params: commentParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateCommentBody } },
    },
  },
  responses: {
    200: jsonResponse("The updated comment", activitySchema),
    400: errorResponse("Invalid body"),
    403: errorResponse("Not the author, or missing task:update permission"),
    404: errorResponse("Comment not found"),
    409: errorResponse(
      "A caller with a token sent [REDACTED:kind] markers that do not match the stored values; keep the markers in place",
    ),
  },
});

const deleteTaskCommentRoute = createRoute({
  method: "delete",
  operationId: "deleteTaskComment",
  path: "/{id}",
  tags: ["Comments"],
  summary: "Delete task comment",
  description: "Delete a comment. Only the comment's author may do this.",
  middleware: [
    workspaceAccess.fromComment(),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: { params: commentParam },
  responses: {
    200: jsonResponse("The deleted comment", activitySchema),
    403: errorResponse("Not the author, or missing task:update permission"),
    404: errorResponse("Comment not found"),
  },
});

const comment = apiRouter()
  .openapi(getTaskCommentsRoute, async (c) =>
    c.json(
      maskForTokenCaller(c, await getComments(c.req.valid("param").taskId)),
      200,
    ),
  )
  .openapi(createTaskCommentRoute, async (c) => {
    const { taskId } = c.req.valid("param");
    const { content, externalUserName, externalSource } = c.req.valid("json");
    if (
      externalUserName &&
      externalSource &&
      !(await hasWorkspacePermission(c, { workspace: ["manage_settings"] }))
    ) {
      throw new HTTPException(403, {
        message:
          "Importing external authors requires workspace:manage_settings permission",
      });
    }
    // Both or neither: a name without a source would render as an
    // unattributed impersonation of a real account.
    const external =
      externalUserName && externalSource
        ? { userName: externalUserName, source: externalSource }
        : undefined;
    const dialog = await dialogMarkFor(c, taskId);
    return c.json(
      maskForTokenCaller(
        c,
        await createComment(
          taskId,
          c.get("userId"),
          content,
          external,
          writerKind(c),
          dialog,
          c.req.header("idempotency-key"),
        ),
      ),
      200,
    );
  })
  .openapi(updateTaskCommentRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { content } = c.req.valid("json");
    const restored = await restoreForTokenCaller(c, content, () =>
      storedCommentContent(id),
    );
    return c.json(
      maskForTokenCaller(
        c,
        await updateComment(c.get("userId"), id, restored, writerKind(c)),
      ),
      200,
    );
  })
  .openapi(deleteTaskCommentRoute, async (c) =>
    c.json(
      maskForTokenCaller(
        c,
        await deleteComment(c.get("userId"), c.req.valid("param").id),
      ),
      200,
    ),
  );

export default comment;
