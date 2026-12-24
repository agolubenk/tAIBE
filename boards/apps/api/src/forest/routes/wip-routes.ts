import {
  apiRouter,
  type BaseVariables,
  createRoute,
  errorResponse,
  jsonResponse,
  z,
} from "../../openapi";
import { requireWorkspacePermission } from "../../utils/require-workspace-permission";
import { maskForTokenCaller } from "../../utils/token-caller-text";
import { workspaceAccess } from "../../utils/workspace-access-middleware";
import { getWipStatus } from "../wip/wip-store";
import { workspaceParam } from "./schema";

const wipStatusSchema = z
  .object({
    count: z.number(),
    limit: z.number(),
    mode: z.enum(["normal", "strict"]),
    allowed: z.boolean(),
    queue: z.array(
      z.object({
        id: z.string(),
        number: z.number().nullable(),
        priority: z.string(),
        blocking: z.boolean(),
      }),
    ),
  })
  .openapi("ForestWipStatus");

const wipStatusRoute = createRoute({
  method: "get",
  operationId: "getForestWipStatus",
  path: "/{workspaceId}/wip-status",
  tags: ["Forest"],
  summary: "What is «в работе» and whether the WIP limit allows another card",
  description:
    "The product's WIP limit (TB-268): how many cards are in progress, the effective limit and mode, whether one more may be taken, and the cards in the order they must be finished (blocking first, then priority, then the lower number).",
  middleware: [
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["read"] }),
  ] as const,
  request: { params: workspaceParam },
  responses: {
    200: jsonResponse("The product's WIP status", wipStatusSchema),
    403: errorResponse("Missing task:read permission"),
  },
});

export const wipRoutes = apiRouter<
  BaseVariables & { workspaceId: string }
>().openapi(wipStatusRoute, async (c) => {
  const { workspaceId } = c.req.valid("param");
  return c.json(
    maskForTokenCaller(
      c,
      await getWipStatus(workspaceId, undefined, c.get("userId")),
    ),
    200,
  );
});
