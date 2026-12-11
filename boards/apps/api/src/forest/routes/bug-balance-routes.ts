import {
  apiRouter,
  type BaseVariables,
  createRoute,
  errorResponse,
  jsonResponse,
} from "../../openapi";
import { maskForTokenCaller } from "../../utils/token-caller-text";
import { requireUserSession } from "../../utils/require-user-session";
import { requireWorkspacePermission } from "../../utils/require-workspace-permission";
import { workspaceAccess } from "../../utils/workspace-access-middleware";
import { readBugBalanceFor } from "../bug-balance/read-bug-balance";
import { writeBugBalance } from "../bug-balance/write-bug-balance";
import { bugBalanceBody, bugBalanceSchema } from "./bug-balance-schema";
import { workspaceParam } from "./schema";

const getRoute = createRoute({
  method: "get",
  operationId: "getForestBugBalance",
  path: "/{workspaceId}/bug-balance",
  tags: ["Forest"],
  summary: "Bug balance of the product",
  description:
    "Open bugs and the net bug growth over 7 days against the product's limits (R-073). Counted over the projects you may open, like the Pulse.",
  middleware: [
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["read"] }),
  ] as const,
  request: { params: workspaceParam },
  responses: {
    200: jsonResponse("The bug balance", bugBalanceSchema),
    403: errorResponse("Missing task:read permission"),
  },
});

const putRoute = createRoute({
  method: "put",
  operationId: "setForestBugBalance",
  path: "/{workspaceId}/bug-balance",
  tags: ["Forest"],
  summary: "Set the product's bug limits",
  description:
    "The product's main admin sets the limits: people with the workspace's manage-settings permission only, not API keys or agents. Only this key of the workspace metadata changes.",
  middleware: [
    workspaceAccess.fromParam(),
    requireUserSession,
    requireWorkspacePermission({ workspace: ["manage_settings"] }),
  ] as const,
  request: {
    params: workspaceParam,
    body: {
      required: true,
      content: { "application/json": { schema: bugBalanceBody } },
    },
  },
  responses: {
    200: jsonResponse("The bug balance with the new limits", bugBalanceSchema),
    400: errorResponse("Invalid limits"),
    403: errorResponse("Missing permission or not a user session"),
    404: errorResponse("Workspace not found"),
  },
});

export const bugBalanceRoutes = apiRouter<
  BaseVariables & { workspaceId: string }
>()
  .openapi(getRoute, async (c) => {
    const { workspaceId } = c.req.valid("param");
    return c.json(
      maskForTokenCaller(
        c,
        await readBugBalanceFor({ workspaceId, userId: c.get("userId") }),
      ),
      200,
    );
  })
  .openapi(putRoute, async (c) => {
    const { workspaceId } = c.req.valid("param");
    await writeBugBalance(workspaceId, c.req.valid("json"));
    return c.json(
      maskForTokenCaller(
        c,
        await readBugBalanceFor({ workspaceId, userId: c.get("userId") }),
      ),
      200,
    );
  });
