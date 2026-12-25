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
import { readAgentHeaders } from "../agent-guard/agent-headers";
import { planActorRollback } from "../history/actor-plan";
import { rollbackActor } from "../history/actor-rollback";
import { listCardHistory } from "../history/card-history";
import { rollbackCard } from "../history/rollback-card";
import { assertTaskInWorkspace } from "../task-scope";
import { cardParam } from "./card-schema";
import { workspaceParam } from "./schema";
import {
  actorPlanBody,
  actorPlanSchema,
  actorRollbackBody,
  actorRollbackSchema,
  historyEntryParam,
  historyQuery,
  historySchema,
  rollbackSchema,
} from "./history-schema";

const HISTORY_DEFAULT = 50;

const getHistoryRoute = createRoute({
  method: "get",
  operationId: "getForestCardHistory",
  path: "/{workspaceId}/cards/{taskId}/history",
  tags: ["Forest"],
  summary: "List a card's edits, newest first",
  description:
    "Every change of the card's content and fields, written by database triggers, so no edit path skips it.",
  middleware: [
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["read"] }),
  ] as const,
  request: { params: cardParam, query: historyQuery },
  responses: {
    200: jsonResponse("The card's edits", historySchema),
    403: errorResponse("Missing task:read permission or project access"),
    404: errorResponse("Task not found"),
  },
});

const rollbackRoute = createRoute({
  method: "post",
  operationId: "rollbackForestCardEdit",
  path: "/{workspaceId}/cards/{taskId}/history/{historyId}/rollback",
  tags: ["Forest"],
  summary: "Undo one edit of a card",
  description:
    "Puts back the values the edit replaced. Refused when a later edit changed one of those fields (undo that one first), and for agents: a rollback is a person's action. The usual rules hold: half-baked only from the owner's session, Notion fields of a mirrored card stay read-only.",
  middleware: [
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: { params: historyEntryParam },
  responses: {
    200: jsonResponse("What the rollback restored", rollbackSchema),
    400: errorResponse("The recorded status no longer exists in the project"),
    403: errorResponse(
      "Missing task:update permission, an agent, or fields this person cannot change",
    ),
    404: errorResponse("Task or history entry not found"),
    409: errorResponse("A later edit changed the same fields"),
  },
});

const actorPlanRoute = createRoute({
  method: "post",
  operationId: "planForestActorRollback",
  path: "/{workspaceId}/actors/rollback-plan",
  tags: ["Forest"],
  summary: "Plan the rollback of one agent or key",
  description:
    "R-023: what a rollback of the actor's edits in the period would do, card by card. Writes nothing. The owner's session only.",
  middleware: [
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["read"] }),
  ] as const,
  request: {
    params: workspaceParam,
    body: {
      required: true,
      content: { "application/json": { schema: actorPlanBody } },
    },
  },
  responses: {
    200: jsonResponse("The plan", actorPlanSchema),
    400: errorResponse("Not an actor id, or until before since"),
    403: errorResponse("Not the owner's session"),
    413: errorResponse("Too many edits in the period"),
  },
});

const actorRollbackRoute = createRoute({
  method: "post",
  operationId: "rollbackForestActor",
  path: "/{workspaceId}/actors/rollback",
  tags: ["Forest"],
  summary: "Roll back the edits of one agent or key",
  description:
    "R-023: puts back what the actor changed in the period, one portion of whole cards per call; `remaining` says how many edits are left. A card changed by someone else since keeps that change. Disable the agent or key first. The owner's session only.",
  middleware: [
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: {
    params: workspaceParam,
    body: {
      required: true,
      content: { "application/json": { schema: actorRollbackBody } },
    },
  },
  responses: {
    200: jsonResponse("What the call rolled back", actorRollbackSchema),
    400: errorResponse("Not an actor id, or until before since"),
    403: errorResponse("Not the owner's session"),
    409: errorResponse(
      "actor_active: the actor can still write; plan_changed: more edits than the confirmed plan",
    ),
    413: errorResponse("Too many edits in the period"),
  },
});

const period = (body: { since: string; until?: string | null }) => ({
  since: new Date(body.since),
  until: body.until ? new Date(body.until) : null,
});

export const historyRoutes = apiRouter<
  BaseVariables & { workspaceId: string }
>()
  .openapi(getHistoryRoute, async (c) => {
    const { workspaceId, taskId } = c.req.valid("param");
    const { take } = c.req.valid("query");
    await assertTaskInWorkspace(taskId, workspaceId, c.get("userId"));
    const entries = await listCardHistory(taskId, take ?? HISTORY_DEFAULT);
    return c.json(maskForTokenCaller(c, { entries }), 200);
  })
  .openapi(rollbackRoute, async (c) => {
    const { workspaceId, taskId, historyId } = c.req.valid("param");
    await assertTaskInWorkspace(taskId, workspaceId, c.get("userId"));
    const result = await rollbackCard({
      workspaceId,
      taskId,
      historyId,
      actor: resolveForestActor(c),
      headers: readAgentHeaders(c),
    });
    return c.json(maskForTokenCaller(c, result), 200);
  })
  .openapi(actorPlanRoute, async (c) => {
    const { workspaceId } = c.req.valid("param");
    const body = c.req.valid("json");
    const plan = await planActorRollback({
      workspaceId,
      actor: body.actor,
      period: period(body),
      caller: resolveForestActor(c),
    });
    return c.json(maskForTokenCaller(c, plan), 200);
  })
  .openapi(actorRollbackRoute, async (c) => {
    const { workspaceId } = c.req.valid("param");
    const body = c.req.valid("json");
    const result = await rollbackActor({
      workspaceId,
      actor: body.actor,
      period: period(body),
      expectEdits: body.expectEdits,
      caller: resolveForestActor(c),
      headers: readAgentHeaders(c),
    });
    return c.json(maskForTokenCaller(c, result), 200);
  });
