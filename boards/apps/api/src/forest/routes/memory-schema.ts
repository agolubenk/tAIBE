import {
  BOARD_KEY_PATTERN,
  QUEUE_ITEM_ID_PATTERN,
} from "@kaneo/claude-mem-reader";
import { nullableResponseTimestamp, z } from "../../openapi";
import { workspaceParam } from "./schema";

// One claude-mem observation that names a key: a pointer and its title,
// never the observation's text (TB-113).
const memoryLineSchema = z.object({
  id: z.number().int(),
  title: z.string().nullable().openapi({
    description:
      "The observation's title, at most 120 characters; a cut inside a word drops that word. For a caller with a token a secret in it reads [REDACTED:<kind>].",
  }),
  project: z.string(),
  createdAt: z.string(),
});

const memoryKeySchema = z.object({
  key: z.string().openapi({
    description:
      "The card id, card key (TB-108), Backlog ID or owner-queue item id.",
  }),
  matchedOn: z.enum(["id", "key", "queue", "backlog"]),
  count: z.number().int().openapi({
    description:
      "Observations of the workspace's claude-mem projects that name the key exactly, at most 500.",
  }),
  capped: z.boolean().openapi({
    description:
      "true when more than 500 observations name the key; latest is then approximate.",
  }),
  latest: z.array(memoryLineSchema).openapi({
    description: "Up to 5, newest first.",
  }),
});

const memoryAvailability = {
  available: z.boolean().openapi({
    description:
      "false when the Mac memory proxy is unreachable and no answer from the last 24 hours is kept, or when the workspace has no claude-mem projects.",
  }),
  reason: z.enum(["worker-unreachable", "no-product-map"]).nullable().openapi({
    description:
      "Why available is false: worker-unreachable — the proxy did not answer; no-product-map — CLAUDE_MEM_PROJECTS names no claude-mem projects for this workspace (R-002), so nothing is read. null when available.",
  }),
  stale: z.boolean().openapi({
    description:
      "true when the proxy is unreachable and the keys are the last answer, at most 24 hours old.",
  }),
  fetchedAt: nullableResponseTimestamp,
};

export const cardMemorySchema = z
  .object({
    ...memoryAvailability,
    keys: z.array(memoryKeySchema),
  })
  .openapi("ForestCardMemory");

// One card of a tree or sector summary: its total exact-key matches and the
// newest observation among its keys (TB-113, C-3).
const summarizedCardSchema = z.object({
  taskId: z.string(),
  number: z.number().nullable(),
  title: z.string(),
  count: z.number().int().openapi({
    description:
      "Exact-key observations of the card's keys, summed; each key is capped at 500.",
  }),
  capped: z.boolean().openapi({
    description:
      "true when at least one of the card's keys had more than 500 observations.",
  }),
  latest: z
    .object({
      key: z
        .string()
        .openapi({ description: "The card key the observation names." }),
      id: z.number().int(),
      title: z.string().nullable(),
      project: z.string(),
      createdAt: z.string(),
    })
    .nullable()
    .openapi({
      description:
        "The newest observation among the card's keys; null when none matched.",
    }),
});

export const forestMemorySummarySchema = z
  .object({
    ...memoryAvailability,
    treeId: z.string().nullable().openapi({
      description: "The tree root the summary was asked for, if any.",
    }),
    sectorId: z.string().nullable().openapi({
      description: "The sector the summary was asked for, if any.",
    }),
    cards: z.array(summarizedCardSchema).openapi({
      description:
        "At most 20 cards of the tree or sector with memory, newest activity first; a card with no naming observation is left out.",
    }),
    truncated: z.boolean().openapi({
      description:
        "true when the tree or sector has more cards than the 20 looked at.",
    }),
    pending: z.number().int().openapi({
      description:
        "Cards not asked within the 3 s budget, or left unasked when the proxy did not answer.",
    }),
  })
  .openapi("ForestMemorySummary");

// Exactly one of the two; the handler refuses both or neither with 400.
export const memorySummaryQuery = z.object({
  treeId: z.string().trim().min(1).max(64).optional().openapi({
    description: "The tree's root card id.",
  }),
  sectorId: z.string().trim().min(1).max(64).optional().openapi({
    description: "An active sector of this workspace.",
  }),
});

export const memoryLookupParam = workspaceParam;

// Exactly one of the two; the handler refuses both or neither with 400.
export const memoryLookupQuery = z.object({
  // The same form as the card's memory keys: a key outside it would be
  // searched under other keys and answered as if it had none (400 instead).
  ticketKey: z
    .string()
    .trim()
    .toUpperCase()
    .regex(BOARD_KEY_PATTERN)
    .optional()
    .openapi({
      description:
        "A card key of this workspace, e.g. TB-108: a project key of 1 to 10 Latin letters and digits, a hyphen and the number.",
    }),
  queueItemId: z.string().regex(QUEUE_ITEM_ID_PATTERN).optional().openapi({
    description: "An owner-queue item id, e.g. d-tb113-mem-1311.",
  }),
});
