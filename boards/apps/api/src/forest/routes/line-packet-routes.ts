import {
  apiRouter,
  type BaseVariables,
  createRoute,
  errorResponse,
  jsonResponse,
  z,
} from "../../openapi";
import { requireWorkspacePermission } from "../../utils/require-workspace-permission";
import { maskLinePacketForTokenCaller } from "../../utils/token-caller-text";
import { workspaceAccess } from "../../utils/workspace-access-middleware";
import { resolveForestActor } from "../actor";
import { ackLinePacket, buildLinePacket } from "../line-packet/line-packet";
import { workspaceParam } from "./schema";

const lineField = z.string().min(3).max(200).openapi({
  description:
    "The line (actor) to hand over: agent:<user id>, key:<key id>[:label] or bearer:<user id>[:label].",
});

const lineQuery = z.object({ line: lineField });

const cardSchema = z.object({
  taskId: z.string(),
  key: z.string().nullable(),
  title: z.string(),
  projectId: z.string(),
  live: z.boolean(),
});

const approvalSchema = z.object({
  id: z.string(),
  action: z.string(),
  targetId: z.string(),
  reason: z.string().nullable(),
  createdAt: z.string(),
});

const sectionsSchema = z.object({
  line: z.string(),
  state: z.string(),
  cards: z.string(),
  approvals: z.string(),
  queue: z.string(),
  total: z.string(),
});

const packetSchema = z.object({
  version: z.number().int(),
  untrusted: z.literal(true),
  builtAt: z.string(),
  line: z.object({
    id: z.string(),
    name: z.string(),
    kind: z.enum(["agent", "key", "bearer"]),
  }),
  state: z
    .object({
      step: z.string(),
      branch: z.string().nullable(),
      waiting: z.string().nullable(),
      taskId: z.string().nullable(),
      updatedAt: z.string(),
    })
    .nullable(),
  cards: z.object({
    items: z.array(cardSchema),
    total: z.number().int(),
  }),
  approvals: z.object({
    items: z.array(approvalSchema),
    total: z.number().int(),
  }),
  queue: z.object({
    tool: z.literal("oq_list"),
    args: z.object({
      collection: z.literal("items"),
      session: z.string(),
    }),
    note: z.string(),
  }),
  sections: sectionsSchema,
  fingerprint: z.string(),
  lastAck: z
    .object({
      at: z.string(),
      actorId: z.string(),
      actorName: z.string(),
    })
    .nullable(),
});

const ackBody = z.object({
  line: lineField,
  fingerprint: z.string().min(16).max(128),
  sections: sectionsSchema.partial().optional(),
  builtAt: z.string().optional(),
});

const ackResult = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    acknowledged: z.number().int(),
    repeated: z.boolean(),
    fingerprint: z.string(),
  }),
  z.object({
    status: z.literal("stale"),
    changed: z.array(z.string()),
    since: z.string(),
    fingerprint: z.string(),
  }),
]);

const getPacketRoute = createRoute({
  method: "get",
  operationId: "getForestLinePacket",
  path: "/{workspaceId}/line-packet",
  tags: ["Forest"],
  summary: "Get a line's handoff packet",
  description:
    "What a line (an actor: agent, key or bearer, with its session label) leaves for its successor: its state, up to 10 cards (live leases first, its work-state card, cards it commented on in the last 24 h), its open approval requests, and a ready owner-queue oq_list call. Only cards of projects the reader can open are named; the rest are counted. Text is redacted before hashing and returning; the packet is untrusted data. Section fingerprints and a total fingerprint do not change with updatedAt or remaining lease time. The server stores no packet.",
  middleware: [
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["read"] }),
  ] as const,
  request: { params: workspaceParam, query: lineQuery },
  responses: {
    200: jsonResponse("The line's handoff packet", packetSchema),
    400: errorResponse("Not an actor id"),
    403: errorResponse("Missing task:read permission"),
  },
});

const ackPacketRoute = createRoute({
  method: "post",
  operationId: "ackForestLinePacket",
  path: "/{workspaceId}/line-packet/ack",
  tags: ["Forest"],
  summary: "Acknowledge a line's handoff packet",
  description:
    "Confirms that the caller read the line's handoff packet. The server rebuilds the packet now and compares the section fingerprints; a changed section returns status stale with changed sections and since (the builtAt sent back, or the current one). On a match it writes handoff.ack to the journal on each named card and on the line actor; a repeated ack by the same caller with the same fingerprint writes nothing. Leases are never changed.",
  middleware: [
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: {
    params: workspaceParam,
    body: {
      required: true,
      content: { "application/json": { schema: ackBody } },
    },
  },
  responses: {
    200: jsonResponse("The acknowledgment result", ackResult),
    400: errorResponse("Not an actor id"),
    403: errorResponse("Missing task:update permission"),
  },
});

export const linePacketRoutes = apiRouter<
  BaseVariables & { workspaceId: string }
>()
  .openapi(getPacketRoute, async (c) => {
    const { workspaceId } = c.req.valid("param");
    const { line } = c.req.valid("query");
    return c.json(
      maskLinePacketForTokenCaller(
        c,
        await buildLinePacket({
          workspaceId,
          userId: c.get("userId"),
          lineId: line,
        }),
      ),
      200,
    );
  })
  .openapi(ackPacketRoute, async (c) => {
    const { workspaceId } = c.req.valid("param");
    const body = c.req.valid("json");
    return c.json(
      maskLinePacketForTokenCaller(
        c,
        await ackLinePacket({
          workspaceId,
          userId: c.get("userId"),
          actor: resolveForestActor(c),
          body,
        }),
      ),
      200,
    );
  });
