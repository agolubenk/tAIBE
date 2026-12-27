import { HTTPException } from "hono/http-exception";
import {
  apiRouter,
  type BaseVariables,
  createRoute,
  errorResponse,
  jsonResponse,
} from "../../openapi";
import getTaskByTicketId from "../../task/controllers/get-task-by-ticket-id";
import { requestWorkspaceScope } from "../../utils/api-key-workspace-scope";
import { requireWorkspacePermission } from "../../utils/require-workspace-permission";
import { maskForTokenCaller } from "../../utils/token-caller-text";
import { workspaceAccess } from "../../utils/workspace-access-middleware";
import { loadCardMemoryKeys } from "../memory/card-memory-keys";
import { getCardMemoryFinder, memoryRoots } from "../memory/memory-reader";
import { assertQueueItemVisible } from "../memory/queue-item-check";
import {
  loadSectorScopeCards,
  loadTreeScopeCards,
  type ScopeCard,
} from "../memory/scope-cards";
import { summarizeCards } from "../memory/summarize-memory";
import { assertTaskInWorkspace } from "../task-scope";
import { cardParam } from "./card-schema";
import {
  cardMemorySchema,
  forestMemorySummarySchema,
  memoryLookupParam,
  memoryLookupQuery,
  memorySummaryQuery,
} from "./memory-schema";

const getMemoryRoute = createRoute({
  method: "get",
  operationId: "getForestCardMemory",
  path: "/{workspaceId}/cards/{taskId}/memory",
  tags: ["Forest"],
  summary: "List claude-mem observations about a card",
  description:
    "For each of the card's keys — its id, board key, Backlog ID and the owner-queue items of its «да» requests, up to 6 — how many claude-mem observations name it exactly and the 5 newest titles. Only the workspace's own claude-mem projects and their worktrees are read (CLAUDE_MEM_PROJECTS); a workspace without them gets available: false, reason no-product-map. Read-only, through the Mac memory proxy; when the proxy is down the last answer is returned, marked stale, for up to 24 hours. A caller with a token (API key, agent key, MCP) reads secrets in the titles as [REDACTED:<kind>]; the web app's session reads them as stored.",
  middleware: [
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["read"] }),
  ] as const,
  request: { params: cardParam },
  responses: {
    200: jsonResponse("The card's observations", cardMemorySchema),
    403: errorResponse("Missing task:read permission or project access"),
    404: errorResponse("Task not found"),
  },
});

const lookupMemoryRoute = createRoute({
  method: "get",
  operationId: "lookupForestMemory",
  path: "/{workspaceId}/memory",
  tags: ["Forest"],
  summary: "List claude-mem observations by card key or owner-queue item",
  description:
    "The same answer as a card's memory, found by exactly one of ticketKey (a card of this workspace, e.g. TB-108: its card memory) or queueItemId (an owner-queue item the t-boards token sees: observations that name it). Any other word cannot be searched.",
  middleware: [
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["read"] }),
  ] as const,
  request: { params: memoryLookupParam, query: memoryLookupQuery },
  responses: {
    200: jsonResponse("The observations", cardMemorySchema),
    400: errorResponse("Neither or both of ticketKey and queueItemId"),
    403: errorResponse("Missing task:read permission or project access"),
    404: errorResponse("No such card in this workspace or no such queue item"),
    503: errorResponse("The owner queue is not linked or did not answer"),
  },
});

const summaryMemoryRoute = createRoute({
  method: "get",
  operationId: "getForestMemorySummary",
  path: "/{workspaceId}/memory/summary",
  tags: ["Forest"],
  summary: "Summarize claude-mem memory over a tree or a sector",
  description:
    "The card memory of a tree (the root card and its subtasks at any depth) or of an active sector, by exactly one of treeId or sectorId: at most 20 cards of the tree or sector with memory, newest activity first, each with its total exact-key matches and the newest title, never the text. The same product boundary, read-only Mac proxy and 24-hour stale copy as a card's memory; at most 4 cards are asked at once within 3 s, the rest is counted in pending. A caller with a token reads secrets in the titles as [REDACTED:<kind>].",
  middleware: [
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["read"] }),
  ] as const,
  request: { params: memoryLookupParam, query: memorySummaryQuery },
  responses: {
    200: jsonResponse(
      "The tree or sector memory summary",
      forestMemorySummarySchema,
    ),
    400: errorResponse("Neither or both of treeId and sectorId"),
    403: errorResponse("Missing task:read permission or project access"),
    404: errorResponse(
      "No such card or no such active sector in this workspace",
    ),
  },
});

// TB-192: titles come from the claude-mem summarizer and can hold a secret.
// A token caller feeds a model and reads them masked; the web app does not
// (TB-143 decision (a)). Read-only, so nothing is restored on write. Both
// routes answer through it: the lookup returns the same titles.
export const memoryRoutes = apiRouter<BaseVariables & { workspaceId: string }>()
  .openapi(getMemoryRoute, async (c) => {
    const { workspaceId, taskId } = c.req.valid("param");
    await assertTaskInWorkspace(taskId, workspaceId, c.get("userId"));
    const memory = await getCardMemoryFinder()(
      await loadCardMemoryKeys(taskId),
      memoryRoots(workspaceId),
    );
    return c.json(maskForTokenCaller(c, memory), 200);
  })
  .openapi(lookupMemoryRoute, async (c) => {
    const { workspaceId } = c.req.valid("param");
    const { ticketKey, queueItemId } = c.req.valid("query");
    if (Boolean(ticketKey) === Boolean(queueItemId)) {
      throw new HTTPException(400, {
        message: "Give exactly one of ticketKey and queueItemId",
      });
    }
    if (queueItemId) {
      await assertQueueItemVisible(workspaceId, queueItemId);
      return c.json(
        maskForTokenCaller(
          c,
          await getCardMemoryFinder()([queueItemId], memoryRoots(workspaceId)),
        ),
        200,
      );
    }
    const userId = c.get("userId");
    const task = await getTaskByTicketId(ticketKey as string, userId, {
      workspaceId,
      apiKeyScope: requestWorkspaceScope(c),
    });
    await assertTaskInWorkspace(task.id, workspaceId, userId);
    const memory = await getCardMemoryFinder()(
      await loadCardMemoryKeys(task.id),
      memoryRoots(workspaceId),
    );
    return c.json(maskForTokenCaller(c, memory), 200);
  })
  .openapi(summaryMemoryRoute, async (c) => {
    const { workspaceId } = c.req.valid("param");
    const { treeId, sectorId } = c.req.valid("query");
    if (Boolean(treeId) === Boolean(sectorId)) {
      throw new HTTPException(400, {
        message: "Give exactly one of treeId and sectorId",
      });
    }
    const userId = c.get("userId");
    let scope: { cards: ScopeCard[]; truncated: boolean };
    if (treeId) {
      await assertTaskInWorkspace(treeId, workspaceId, userId);
      scope = await loadTreeScopeCards(workspaceId, userId, treeId);
    } else {
      const sector = await loadSectorScopeCards(
        workspaceId,
        userId,
        sectorId as string,
      );
      if (!sector) {
        throw new HTTPException(404, { message: "Sector not found" });
      }
      scope = sector;
    }
    const roots = memoryRoots(workspaceId);
    if (roots.length === 0) {
      return c.json(
        maskForTokenCaller(c, {
          available: false,
          reason: "no-product-map" as const,
          stale: false,
          fetchedAt: null,
          treeId: treeId ?? null,
          sectorId: sectorId ?? null,
          cards: [],
          truncated: scope.truncated,
          pending: 0,
        }),
        200,
      );
    }
    const summary = await summarizeCards(scope.cards, {
      keysFor: loadCardMemoryKeys,
      find: getCardMemoryFinder(),
      roots,
    });
    return c.json(
      maskForTokenCaller(c, {
        available: summary.answer?.available ?? true,
        reason: summary.answer?.reason ?? null,
        stale: summary.answer?.stale ?? false,
        fetchedAt: summary.answer?.fetchedAt ?? null,
        treeId: treeId ?? null,
        sectorId: sectorId ?? null,
        cards: summary.cards,
        truncated: scope.truncated,
        pending: summary.pending,
      }),
      200,
    );
  });
