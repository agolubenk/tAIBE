import {
  nullableResponseTimestamp,
  pagingNumber,
  responseTimestamp,
  z,
} from "../../openapi";
import { FIRE_REASONS } from "../read/fire-reason";
import { pageQuery } from "./schema";

// R-090: the agents' feed and what is on fire.
export const journalQuery = pageQuery.extend({
  actor: z.enum(["agent", "all"]).optional().openapi({
    description: "agent (default) shows agents only; all adds people.",
  }),
  outcome: z.enum(["denied"]).optional().openapi({
    description: "denied keeps only refused actions.",
  }),
});

export const journalSchema = z
  .object({
    items: z.array(
      z.object({
        id: z.string(),
        actorKind: z.string(),
        // TB-43 S43-2: the exact actor_id the rollback routes take.
        // Optional in the type only: the answer always has it.
        actorId: z.string().optional().openapi({
          description:
            "The actor's id as the journal stores it (user id, key:<id>, agent:<id>, system:<name>).",
        }),
        actorName: z.string(),
        action: z.string(),
        targetType: z.string(),
        targetId: z.string(),
        outcome: z.string(),
        detail: z.string().nullable(),
        createdAt: responseTimestamp,
        taskNumber: z.number().nullable(),
        taskTitle: z.string().nullable(),
        projectId: z.string().nullable(),
        projectName: z.string().nullable(),
      }),
    ),
    nextCursor: z.string().nullable(),
  })
  .openapi("ForestJournal");

export const firesQuery = z.object({
  take: pagingNumber(1, 100).optional(),
});

export const firesSchema = z
  .object({
    total: z.number(),
    items: z.array(
      z.object({
        taskId: z.string(),
        number: z.number().nullable(),
        title: z.string(),
        status: z.string(),
        priority: z.string(),
        kind: z.string().nullable(),
        severity: z.string().nullable(),
        projectId: z.string(),
        projectName: z.string(),
        createdAt: responseTimestamp,
        hot: z.boolean(),
        // TB-45 rule 8: additive fields. The server always sends them; a
        // client that does not know them reads the item as before.
        reason: z.enum(FIRE_REASONS).optional().openapi({
          description:
            "Why the card is listed: bug, urgent, episode_overdue (an open episode of a periodic card past its due date) or review_due (the review date of an accepted card has come).",
        }),
        dueAt: nullableResponseTimestamp.optional().openapi({
          description:
            "The episode's due date or the review date (midnight UTC); null for bugs and urgent cards.",
        }),
        root: z
          .object({
            taskId: z.string(),
            number: z.number().nullable(),
            title: z.string(),
            projectId: z.string(),
          })
          .nullable()
          .optional()
          .openapi({
            description:
              "The permanent card to link to: the periodic root of an overdue episode, the accepted card itself for a review; null otherwise, and null when the reader may not open the root.",
          }),
      }),
    ),
  })
  .openapi("ForestFires");
