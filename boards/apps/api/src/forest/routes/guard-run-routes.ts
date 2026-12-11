import { bodyLimit } from "hono/body-limit";
import {
  apiRouter,
  type BaseVariables,
  createRoute,
  errorResponse,
  jsonResponse,
} from "../../openapi";
import { requireWorkspacePermission } from "../../utils/require-workspace-permission";
import { maskForTokenCaller } from "../../utils/token-caller-text";
import { workspaceAccess } from "../../utils/workspace-access-middleware";
import { resolveForestActor } from "../actor";
import { ForestError } from "../forest-error";
import { recordGuardRun } from "../guard-run/record-guard-run";
import { isFromFuture } from "../guard-run/run-order";
import { assertTaskInWorkspace } from "../task-scope";
import { cardParam } from "./card-schema";
import {
  cardGuardRunBody,
  GUARD_RUN_BODY_MAX,
  guardRunResultSchema,
} from "./guard-run-schema";

// Rule 7: the boards API has no body limit of its own; these routes set 8 KB.
const guardRunBodyLimit = bodyLimit({
  maxSize: GUARD_RUN_BODY_MAX,
  onError: () => {
    throw new ForestError("too_large", "the body is over 8 KB");
  },
});

const recordCardGuardRunRoute = createRoute({
  method: "post",
  operationId: "recordForestCardGuardRun",
  path: "/{workspaceId}/cards/{taskId}/guard-runs",
  tags: ["Forest"],
  summary: "Record a guard run of a check card",
  description:
    "TB-45 rule 7. The owner's session only, no lease: a run is only added. A newer run by (runCreatedAt, attempt, runId) moves the card's result and streak; a red one opens a child bug, or comments into the open bug of the last red. An older run is a history row only. The same runUrl again is one row. A ci card takes runs only from CI, through the workspace route.",
  middleware: [
    guardRunBodyLimit,
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: {
    params: cardParam,
    body: {
      required: true,
      content: { "application/json": { schema: cardGuardRunBody } },
    },
  },
  responses: {
    200: jsonResponse("The run as recorded", guardRunResultSchema),
    400: errorResponse(
      "The body does not pass the schema, or run_in_future: ranAt or runCreatedAt is later than now + 5 min",
    ),
    403: errorResponse(
      "owner_session_required: not the owner's own session (an agent key or a member)",
    ),
    404: errorResponse("Workspace or task not found"),
    409: errorResponse(
      "not_check: the card is not a check card; ci_card: a ci card takes runs only from CI",
    ),
    413: errorResponse("too_large: the body is over 8 KB"),
  },
});

export const guardRunRoutes = apiRouter<
  BaseVariables & { workspaceId: string }
>().openapi(recordCardGuardRunRoute, async (c) => {
  const { workspaceId, taskId } = c.req.valid("param");
  const actor = resolveForestActor(c);
  if (actor.kind !== "owner-ui") {
    throw new ForestError(
      "owner_session_required",
      "a guard run on a card comes from the owner's session; CI and Nerve use the workspace route",
    );
  }
  await assertTaskInWorkspace(taskId, workspaceId, c.get("userId"));
  const body = c.req.valid("json");
  const ranAt = new Date(body.ranAt);
  const runCreatedAt = body.runCreatedAt ? new Date(body.runCreatedAt) : ranAt;
  if (isFromFuture([ranAt, runCreatedAt], new Date())) {
    throw new ForestError(
      "run_in_future",
      "ranAt and runCreatedAt may not be later than now + 5 min",
    );
  }
  const result = await recordGuardRun({
    workspaceId,
    taskId,
    route: "card",
    actorId: actor.id,
    run: {
      status: body.status,
      runUrl: body.runUrl,
      summary: body.summary ?? null,
      source: body.source ?? "manual",
      ranAt,
      key: { runCreatedAt, attempt: body.attempt ?? 1, runId: body.runId ?? 0 },
    },
  });
  // TB-204: every forest answer goes through the mask, ids and flags too.
  return c.json(maskForTokenCaller(c, result), 200);
});
