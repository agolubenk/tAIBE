import { eq } from "drizzle-orm";
import db from "../database";
import { externalLinkTable } from "../database/schema";
import {
  apiRouter,
  type BaseVariables,
  createRoute,
  errorResponse,
  jsonResponse,
} from "../openapi";
import { requireWorkspacePermission } from "../utils/require-workspace-permission";
import {
  maskForTokenCaller,
  refuseMarkerForTokenCaller,
} from "../utils/token-caller-text";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import createExternalLink from "./controllers/create-external-link";
import deleteExternalLink from "./controllers/delete-external-link";
import requestPullRequestReview from "./controllers/request-pull-request-review";
import { ApiError } from "../errors/api-error";
import { resolveForestActor } from "../forest/actor";
import {
  createdExternalLinkSchema,
  deletedExternalLinkSchema,
  externalLinkListSchema,
  externalLinkSchema,
} from "./response";
import {
  createExternalLinkBody,
  deleteExternalLinkParam,
  taskIdParam,
} from "./schema";

const createExternalLinkRoute = createRoute({
  method: "post",
  operationId: "createExternalLink",
  path: "/task/{taskId}",
  tags: ["External Links"],
  summary: "Create an external link",
  description: "Add a resource link to a task",
  middleware: [
    workspaceAccess.fromTaskId("taskId"),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: {
    params: taskIdParam,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createExternalLinkBody,
        },
      },
    },
  },
  responses: {
    200: jsonResponse(
      "External link created successfully",
      createdExternalLinkSchema,
    ),
    400: errorResponse("Invalid external link data"),
    401: errorResponse("Unauthorized"),
    403: errorResponse("No permission to update the task"),
    404: errorResponse("Task not found"),
    409: errorResponse(
      "A caller with a token sent a [REDACTED:kind] marker in the URL or title; a new link has no stored value to restore",
    ),
  },
});

const deleteExternalLinkRoute = createRoute({
  method: "delete",
  operationId: "deleteExternalLink",
  path: "/task/{taskId}/{id}",
  tags: ["External Links"],
  summary: "Remove a manual resource link",
  description:
    "Remove a manually added link from a task. Integration-managed links cannot be removed through this endpoint.",
  middleware: [
    workspaceAccess.fromTaskId("taskId"),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: { params: deleteExternalLinkParam },
  responses: {
    200: jsonResponse("Resource link removed", deletedExternalLinkSchema),
    400: errorResponse("Invalid link data"),
    401: errorResponse("Unauthorized"),
    403: errorResponse("No permission to update the task"),
    404: errorResponse("Task or manual resource link not found"),
  },
});

const requestPullRequestReviewRoute = createRoute({
  method: "post",
  operationId: "requestPullRequestReview",
  path: "/task/{taskId}/{id}/review-request",
  tags: ["External Links"],
  summary: "Ask for an LLM review of a pull request",
  description:
    "TB-172 (S23-6). Sets the `review-requested` label on the linked GitHub pull request through the GitHub App; the Mac runs the review and removes the label. The live pull request decides; the link metadata keeps reviewRequested and fromFork, so the state survives a reload. The same label set by hand on GitHub starts the same review.",
  middleware: [
    workspaceAccess.fromTaskId("taskId"),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: { params: deleteExternalLinkParam },
  responses: {
    200: jsonResponse(
      "The link with reviewRequested: true",
      externalLinkSchema,
    ),
    400: errorResponse(
      "NOT_A_PULL_REQUEST: the link is not a pull request; GITHUB_APP_MISSING: no verified GitHub App integration, or the repository changed",
    ),
    401: errorResponse("Unauthorized"),
    403: errorResponse(
      "No permission to update the task; OWNER_SESSION_REQUIRED: not the owner's browser session",
    ),
    404: errorResponse(
      "Task or link not found; PR_NOT_FOUND: the repository has no such pull request",
    ),
    409: errorResponse(
      "REVIEW_RUNNING: the label is already on; PR_CLOSED: the pull request is closed",
    ),
    422: errorResponse(
      "PR_FROM_FORK: the pull request comes from another repository; no label is set",
    ),
    502: errorResponse(
      "GITHUB_UNAVAILABLE: GitHub did not answer in 10 s or refused the request",
    ),
  },
});

const getExternalLinksByTaskRoute = createRoute({
  method: "get",
  operationId: "getExternalLinksByTask",
  path: "/task/{taskId}",
  tags: ["External Links"],
  summary: "Get task external links",
  description:
    "Get manually added resource links and links from connected integrations, such as GitHub or Gitea issues.",
  middleware: [
    workspaceAccess.fromTaskId("taskId"),
    requireWorkspacePermission({ task: ["read"] }),
  ] as const,
  request: { params: taskIdParam },
  responses: {
    200: jsonResponse("External links for the task", externalLinkListSchema),
    403: errorResponse("No access to the project, or missing read permission"),
    404: errorResponse("Task not found"),
  },
});

const externalLink = apiRouter<BaseVariables & { workspaceId: string }>()
  .openapi(createExternalLinkRoute, async (c) => {
    const { taskId } = c.req.valid("param");
    const { url, title } = c.req.valid("json");
    // TB-144: task reads mask link URLs and titles for a caller with a token.
    for (const value of [url, title]) {
      refuseMarkerForTokenCaller(
        c,
        value,
        "Send the full URL and title; a person copies a masked link in the web app.",
      );
    }

    const link = await createExternalLink({
      taskId,
      url,
      title,
      userId: c.get("userId"),
    });

    return c.json(
      maskForTokenCaller(c, {
        ...link,
        metadata: link.metadata ? JSON.parse(link.metadata) : null,
      }),
      200,
    );
  })
  .openapi(deleteExternalLinkRoute, async (c) => {
    const { taskId, id } = c.req.valid("param");
    return c.json(
      maskForTokenCaller(
        c,
        await deleteExternalLink({ taskId, id, userId: c.get("userId") }),
      ),
      200,
    );
  })
  .openapi(requestPullRequestReviewRoute, async (c) => {
    const { taskId, id } = c.req.valid("param");
    // S23-6: a run spends the review budget, so only the owner's own browser
    // session presses the button; a key, a bearer token or a member gets 403.
    // This guards the button only: write access to the repository can set the
    // same label on GitHub, and that starts a run too.
    if (resolveForestActor(c).kind !== "owner-ui") {
      throw new ApiError(403, {
        code: "OWNER_SESSION_REQUIRED",
        message:
          "Only the instance owner's browser session can ask for a review.",
      });
    }
    return c.json(
      maskForTokenCaller(
        c,
        await requestPullRequestReview({ taskId, id, userId: c.get("userId") }),
      ),
      200,
    );
  })
  .openapi(getExternalLinksByTaskRoute, async (c) => {
    const { taskId } = c.req.valid("param");

    const links = await db.query.externalLinkTable.findMany({
      where: eq(externalLinkTable.taskId, taskId),
      with: {
        // Never widen this: integration.config holds plaintext provider
        // secrets and this route is reachable by any workspace member.
        integration: { columns: { id: true, type: true } },
      },
    });

    return c.json(
      maskForTokenCaller(
        c,
        links.map((link) => ({
          ...link,
          metadata: link.metadata ? JSON.parse(link.metadata) : null,
        })),
      ),
      200,
    );
  });

export default externalLink;
