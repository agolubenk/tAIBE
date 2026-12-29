import { z } from "../../openapi";

// The finding route has no body limit of its own in the API; it sets 32 KB.
export const FINDING_BODY_MAX = 32 * 1024;

const text = (max: number) => z.string().trim().min(1).max(max);

export const FINGERPRINT = /^[0-9a-f]{64}$/;

export const findingBody = z
  .object({
    projectId: text(64).openapi({
      description: "The project of a new bug card.",
    }),
    fingerprint: z.string().regex(FINGERPRINT).openapi({
      description:
        "sha256 hex of the tool, the rule, the path and the normalised fragment (TB-170).",
    }),
    source: z
      .string()
      .regex(/^[a-z0-9][a-z0-9._-]{0,39}$/)
      .openapi({
        description:
          "The tool, e.g. react-doctor or review-chain. Improver agents drop react-doctor findings (N-005).",
      }),
    title: text(200),
    description: z.string().max(20_000),
    severity: text(32).optional(),
    files: z.array(text(500)).max(20).optional(),
    runUrl: text(500).optional().openapi({
      description:
        "The run that saw the finding. A repeat with the same runUrl changes nothing.",
    }),
  })
  .strict();

export type FindingBody = z.output<typeof findingBody>;

export const findingResultSchema = z
  .object({
    taskId: z.string(),
    action: z.enum(["created", "commented", "unchanged"]).openapi({
      description:
        "created: a new bug card; commented: a comment on the open card of this fingerprint; unchanged: that card already has this run.",
    }),
    regressionOf: z.string().nullable().openapi({
      description:
        "A new card for a fingerprint whose last card is closed: the id of that card, linked as related.",
    }),
  })
  .openapi("ForestFindingResult");

export type FindingResult = z.output<typeof findingResultSchema>;
