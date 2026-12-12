import {
  apiRouter,
  type BaseVariables,
  createRoute,
  errorResponse,
  jsonResponse,
  nullableResponseTimestamp,
  responseTimestamp,
  z,
} from "../../openapi";
import { requireWorkspacePermission } from "../../utils/require-workspace-permission";
import { maskForTokenCaller } from "../../utils/token-caller-text";
import { workspaceAccess } from "../../utils/workspace-access-middleware";
import { PERMANENCE } from "../permanence/permanence-params";
import {
  GREEN_STREAK_MAX,
  listPermanent,
  PERMANENT_MAX,
  URGENCIES,
} from "../read/list-permanent";
import { workspaceParam } from "./schema";

const permanentCardSchema = z
  .object({
    taskId: z.string(),
    number: z.number().nullable(),
    title: z.string(),
    status: z.string(),
    priority: z.string().nullable(),
    projectId: z.string(),
    projectName: z.string(),
    permanence: z.enum(PERMANENCE),
    permanenceParams: z.record(z.string(), z.unknown()).nullable().openapi({
      description:
        "The params of the category; for check the guard (kind, ref, repo). Masked for a caller with a token.",
    }),
    nextDueAt: nullableResponseTimestamp,
    urgency: z.enum(URGENCIES).nullable().openapi({
      description:
        "red — the newest guard run is red; overdue — a periodic due date or a focus episode date has passed; review — the review date of accepted has come.",
    }),
    greenStreak: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .openapi({
        description: `check: green runs since the newest red, counted up to ${GREEN_STREAK_MAX} (show ${GREEN_STREAK_MAX}+); null for other categories.`,
      }),
    lastRun: z
      .object({
        status: z.enum(["green", "red"]),
        ranAt: responseTimestamp,
        runUrl: z.string(),
        bugTaskId: z.string().nullable(),
      })
      .nullable(),
  })
  .openapi("PermanentCard");

const permanentSchema = z
  .object({
    total: z.number().openapi({
      description: `All cards with a category you may open; the lanes hold at most ${PERMANENT_MAX}, urgent first.`,
    }),
    lanes: z.object(
      Object.fromEntries(
        PERMANENCE.map((category) => [category, z.array(permanentCardSchema)]),
      ) as Record<
        (typeof PERMANENCE)[number],
        z.ZodArray<typeof permanentCardSchema>
      >,
    ),
  })
  .openapi("PermanentQuestions");

const listPermanentRoute = createRoute({
  method: "get",
  operationId: "listForestPermanent",
  path: "/{workspaceId}/permanent",
  tags: ["Forest"],
  summary: "List permanent questions",
  description: `Cards with a category (TB-45), by lane, at most ${PERMANENT_MAX}: a red guard run first, then overdue, then a review due, then the oldest. Cards of projects you may not open and of archived projects are left out.`,
  middleware: [
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["read"] }),
  ] as const,
  request: { params: workspaceParam },
  responses: {
    200: jsonResponse("Permanent questions by lane", permanentSchema),
    403: errorResponse("Missing task:read permission"),
  },
});

export const permanentRoutes = apiRouter<
  BaseVariables & { workspaceId: string }
>().openapi(listPermanentRoute, async (c) => {
  const { workspaceId } = c.req.valid("param");
  return c.json(
    maskForTokenCaller(
      c,
      await listPermanent({ workspaceId, userId: c.get("userId") }),
    ),
    200,
  );
});
