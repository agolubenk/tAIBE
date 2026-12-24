import { bodyLimit } from "hono/body-limit";
import {
  apiRouter,
  type BaseVariables,
  createRoute,
  errorResponse,
  jsonResponse,
} from "../../openapi";
import { assertProjectAccess } from "../../project-access/assert-project-access";
import { requireWorkspacePermission } from "../../utils/require-workspace-permission";
import { maskForTokenCaller } from "../../utils/token-caller-text";
import { workspaceAccess } from "../../utils/workspace-access-middleware";
import { resolveForestActor } from "../actor";
import { ForestError } from "../forest-error";
import { reportFinding } from "../finding/report-finding";
import {
  FINDING_BODY_MAX,
  findingBody,
  findingResultSchema,
} from "./finding-schema";
import { workspaceParam } from "./schema";

const findingBodyLimit = bodyLimit({
  maxSize: FINDING_BODY_MAX,
  onError: () => {
    throw new ForestError("too_large", "the body is over 32 KB");
  },
});

const reportFindingRoute = createRoute({
  method: "post",
  operationId: "reportForestFinding",
  path: "/{workspaceId}/findings",
  tags: ["Forest"],
  summary: "Report a CI or review finding",
  description:
    "TB-170 (S23-4). One call per finding, under a lock on (workspace, fingerprint). An open card with this fingerprint gets a comment, once per runUrl; with no open card a new bug card is made in projectId, linked as related to the last closed card of the fingerprint (a regression). Different fingerprints never merge, and no card is closed automatically.",
  middleware: [
    findingBodyLimit,
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["create"] }),
  ] as const,
  request: {
    params: workspaceParam,
    body: {
      required: true,
      content: { "application/json": { schema: findingBody } },
    },
  },
  responses: {
    200: jsonResponse("What the finding did", findingResultSchema),
    400: errorResponse("The body does not pass the schema"),
    403: errorResponse("No task:create in the workspace or no project access"),
    404: errorResponse("Workspace or project not found"),
    413: errorResponse("too_large: the body is over 32 KB"),
  },
});

export const findingRoutes = apiRouter<
  BaseVariables & { workspaceId: string }
>().openapi(reportFindingRoute, async (c) => {
  const { workspaceId } = c.req.valid("param");
  const finding = c.req.valid("json");
  const actor = resolveForestActor(c);
  const userId = c.get("userId");
  await assertProjectAccess(userId, finding.projectId);
  const result = await reportFinding({
    workspaceId,
    userId,
    actorId: actor.id,
    finding,
  });
  // TB-204: every forest answer goes through the mask, ids and flags too.
  return c.json(maskForTokenCaller(c, result), 200);
});
