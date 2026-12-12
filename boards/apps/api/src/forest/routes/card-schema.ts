import { nullableResponseTimestamp, z } from "../../openapi";
import { CARD_KINDS } from "../card/card-fields";
import { PERMANENCE } from "../permanence/permanence-params";
import { workspaceParam } from "./schema";

export const cardParam = workspaceParam.extend({ taskId: z.string() });

// Notion fields (R-024) and what the agent did on the card. Read-only from
// Notion while a card is mirrored (R-081).
export const cardMetaSchema = z
  .object({
    taskId: z.string(),
    kind: z.enum(CARD_KINDS),
    severity: z.string().nullable(),
    backlogId: z.string().nullable(),
    halfBaked: z.boolean(),
    report: z.string().nullable(),
    notionPageId: z.string().nullable(),
    notionStatus: z.string().nullable(),
    executor: z.string().nullable(),
    branch: z.string().nullable(),
    pullRequests: z.array(z.string()),
    files: z.array(z.string()),
    tokens: z.number().nullable(),
    costUsd: z.number().nullable(),
    contextPack: z.string().nullable(),
    permanence: z.enum(PERMANENCE).nullable().openapi({
      description:
        "A permanent question (R-100): check, periodic, focus or accepted. The card never closes.",
    }),
    permanenceParams: z.record(z.string(), z.unknown()).nullable(),
    nextDueAt: nullableResponseTimestamp.openapi({
      description:
        "When the scheduler acts on the card next. Read-only; not in the history.",
    }),
    fingerprint: z.string().nullable().openapi({
      description:
        "A finding's fingerprint (TB-170): sha256 of the tool, the rule, the path and the normalised fragment. Set once by the finding route; read-only.",
    }),
    findingSource: z.string().nullable().openapi({
      description:
        "The tool that found it, e.g. react-doctor or review-chain. Improver agents drop react-doctor findings (N-005).",
    }),
    updatedBy: z.string().nullable(),
    updatedAt: nullableResponseTimestamp,
    revision: z.string().nullable().openapi({
      description:
        "Send it back as expectedMetaRevision so a change made since your read is not overwritten. null: the card has no fields yet.",
    }),
    mirrored: z.boolean().openapi({
      description:
        "Notion is the source of this card's Notion fields: it came from a Notion page and the mirror runs for the workspace (R-081). They are read-only while true.",
    }),
  })
  .openapi("ForestCardMeta");
