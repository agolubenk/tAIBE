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
import { readAgentHeaders } from "../agent-guard/agent-headers";
import { loadCardMeta, toCardMeta } from "../card/card-meta";
import {
  journalMissingMetaRevision,
  MISSING_REVISION_ERROR,
  missingRevisionState,
} from "../card/meta-revision-guard";
import { cardMetaWrite } from "../card/card-patch";
import { restoreMetaText } from "../card/restore-meta-text";
import { setCardMeta } from "../card/set-card-meta";
import { assertTaskInWorkspace } from "../task-scope";
import { cardMetaSchema, cardParam } from "./card-schema";

const getCardMetaRoute = createRoute({
  method: "get",
  operationId: "getForestCardMeta",
  path: "/{workspaceId}/cards/{taskId}/meta",
  tags: ["Forest"],
  summary: "Get a card's Notion and agent fields",
  description:
    "A card nobody wrote fields for answers the defaults: kind task, not half-baked, empty lists. A caller with a token (API key, agent key, MCP) reads secrets in the text as [REDACTED:<kind>]; the web app's session reads the text as stored.",
  middleware: [
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["read"] }),
  ] as const,
  request: { params: cardParam },
  responses: {
    200: jsonResponse("The card's fields", cardMetaSchema),
    403: errorResponse("Missing task:read permission or project access"),
    404: errorResponse("Task not found"),
  },
});

const setCardMetaRoute = createRoute({
  method: "put",
  operationId: "setForestCardMeta",
  path: "/{workspaceId}/cards/{taskId}/meta",
  tags: ["Forest"],
  summary: "Change a card's Notion and agent fields",
  description:
    "Sends only the fields to change; null clears one. expectedMetaRevision (the revision from the read) refuses the write if the fields changed since; agents must send it (400 missing_meta_revision once they have gone three days without). An agent writes under its lease (x-t-boards-session, x-t-boards-fence) and changes Notion fields only on cards it created. Half-baked moves only from the owner's own session. A card mirrored from Notion keeps its Notion fields read-only. A caller with a token sends report or context pack back with the [REDACTED:<kind>] markers it read: they get the stored values back. A marker in another field is stored as it came. The answer is masked as the read is.",
  middleware: [
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: {
    params: cardParam,
    body: {
      required: true,
      content: { "application/json": { schema: cardMetaWrite } },
    },
  },
  responses: {
    200: jsonResponse("The card's fields after the change", cardMetaSchema),
    400: errorResponse(
      "missing_meta_revision: an agent sent no expectedMetaRevision after three days without one; read the meta and send it",
    ),
    403: errorResponse(
      "Missing task:update permission, or the fields are not this actor's to change",
    ),
    404: errorResponse("Task not found"),
    409: errorResponse(
      "No live lease of this session, the Backlog ID is taken, revision_conflict: the fields moved past expectedMetaRevision (the message names the current revision), or REDACTED_MARKERS_MISMATCH: a block with a [REDACTED:…] marker in report or context pack does not match the stored text",
    ),
  },
});

export const cardRoutes = apiRouter<BaseVariables & { workspaceId: string }>()
  .openapi(getCardMetaRoute, async (c) => {
    const { workspaceId, taskId } = c.req.valid("param");
    await assertTaskInWorkspace(taskId, workspaceId, c.get("userId"));
    return c.json(
      maskForTokenCaller(c, toCardMeta(taskId, await loadCardMeta(taskId))),
      200,
    );
  })
  .openapi(setCardMetaRoute, async (c) => {
    const { workspaceId, taskId } = c.req.valid("param");
    await assertTaskInWorkspace(taskId, workspaceId, c.get("userId"));
    const { expectedMetaRevision, ...patch } = c.req.valid("json");
    const actor = resolveForestActor(c);
    // TB-146: an agent writing without the revision is refused once its
    // counter stayed 0 for three days; the owner's write is not checked.
    const missing =
      actor.kind === "agent" && expectedMetaRevision === undefined;
    if (missing && (await missingRevisionState(workspaceId, actor)).refused) {
      throw new ForestError("missing_meta_revision", MISSING_REVISION_ERROR);
    }
    const meta = await setCardMeta({
      workspaceId,
      taskId,
      actor,
      headers: readAgentHeaders(c),
      patch,
      restore: (stored) => restoreMetaText(c, patch, stored),
      expectedRevision: expectedMetaRevision,
    });
    // Counted only after the write went through: a rejected attempt (no
    // lease, a forbidden field) wrote nothing and must not count.
    if (missing) await journalMissingMetaRevision(workspaceId, actor, taskId);
    return c.json(maskForTokenCaller(c, meta), 200);
  });
