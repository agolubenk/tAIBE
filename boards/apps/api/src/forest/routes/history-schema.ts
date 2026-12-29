import { pagingNumber, responseTimestamp, z } from "../../openapi";
import { LOAD_MAX } from "../history/actor-edits";
import { HISTORY_PAGE_MAX } from "../history/card-history";
import { cardMetaSchema, cardParam } from "./card-schema";

export const historyQuery = z.object({
  take: pagingNumber(1, HISTORY_PAGE_MAX).optional(),
});

export const historyEntryParam = cardParam.extend({ historyId: z.string() });

const fieldChange = z.object({ from: z.unknown(), to: z.unknown() });

// One edit of a card (R-023): what it changed, field by field.
export const historyEntrySchema = z
  .object({
    id: z.string(),
    kind: z.enum(["task", "meta"]).openapi({
      description:
        "task: title, description, status, priority, assignee, dates. meta: the card fields.",
    }),
    revision: z.number().nullable().openapi({
      description: "task edits: the revision the edit replaced.",
    }),
    changes: z.record(z.string(), fieldChange),
    actorId: z.string().nullable().openapi({
      description:
        "The agent or t-boards session behind the edit; null for a person's edit on kaneo's routes (kaneo's activity names them).",
    }),
    createdAt: responseTimestamp,
  })
  .openapi("ForestCardHistoryEntry");

export const historySchema = z
  .object({ entries: z.array(historyEntrySchema) })
  .openapi("ForestCardHistory");

export const rollbackSchema = z
  .object({
    kind: z.enum(["task", "meta"]),
    revision: z.number().nullable().openapi({
      description: "task rollbacks: the card's revision after it.",
    }),
    meta: cardMetaSchema.nullable(),
  })
  .openapi("ForestCardRollback");

// R-023 S43-1 (TB-43): the rollback of one actor in one period.
const actorPeriod = {
  actor: z.string().min(1).max(300).openapi({
    description:
      "agent:<userId>, key:<apiKeyId> or bearer:<userId>; a :<label> suffix names the same key.",
  }),
  since: z.iso.datetime({ offset: true }),
  until: z.iso.datetime({ offset: true }).nullable().optional().openapi({
    description: "Omitted or null: up to now.",
  }),
};

export const actorPlanBody = z
  .object(actorPeriod)
  .openapi("ForestActorRollbackPlanRequest");

export const actorRollbackBody = z
  .object({
    ...actorPeriod,
    expectEdits: z.number().int().min(0).max(LOAD_MAX).openapi({
      description:
        "counts.revert of the plan the owner confirmed; more edits to revert now → 409 plan_changed.",
    }),
  })
  .openapi("ForestActorRollbackRequest");

const verdict = z.enum(["revert", "already", "conflict", "fixed"]);
// TB-43 S43-2: what the panel needs to name a card and link to it.
const cardRefs = z
  .array(
    z.object({
      taskId: z.string(),
      number: z.number().nullable(),
      title: z.string(),
      projectId: z.string(),
    }),
  )
  .openapi({
    description:
      "The cards this answer names, once each, in the order of first mention; a card deleted since is left out.",
  });

const capped = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), total: z.number() });

export const actorPlanSchema = z
  .object({
    actor: z.string(),
    actorName: z.string(),
    status: z.enum(["active", "off", "unchecked"]).openapi({
      description:
        "active: the agent or key can still write, the rollback is refused. unchecked: a bearer session.",
    }),
    warnings: z.array(z.string()),
    edits: z.array(
      z.object({
        taskId: z.string(),
        historyId: z.string(),
        kind: z.enum(["task", "meta"]),
        fields: z.array(z.string()),
        verdict,
        reason: z.string().nullable(),
        createdAt: z.string().openapi({ format: "date-time" }),
      }),
    ),
    counts: z.object({
      revert: z.number(),
      already: z.number(),
      conflict: z.number(),
      fixed: z.number(),
    }),
    cards: z.number(),
    truncated: z.boolean(),
    cardRefs,
    created: capped(z.string()).openapi({
      description: "Cards the actor created: listed, not deleted.",
    }),
    comments: capped(
      z.object({
        id: z.string(),
        taskId: z.string(),
        createdAt: responseTimestamp,
      }),
    ),
    pendingApprovals: z.number(),
    editsElsewhere: z.number().openapi({
      description: "The actor's edits in other workspaces; they stay.",
    }),
  })
  .openapi("ForestActorRollbackPlan");

export const actorRollbackSchema = z
  .object({
    counts: z.object({
      reverted: z.number(),
      already: z.number(),
      conflict: z.number(),
      fixed: z.number(),
      failed: z.number(),
    }),
    remaining: z.number().openapi({
      description:
        "Edits still to revert, failed cards included. Call again with expectEdits set to this number; stop when a call reverts nothing. An edit made after the plan answers 409 plan_changed: build the plan again.",
    }),
    approvalsRejected: z.number(),
    cards: z.array(
      z.object({
        taskId: z.string(),
        ok: z.boolean(),
        error: z.string().nullable(),
        reverted: z.number(),
        conflicts: z.array(
          z.object({ historyId: z.string(), reason: z.string() }),
        ),
      }),
    ),
    cardRefs,
  })
  .openapi("ForestActorRollback");
