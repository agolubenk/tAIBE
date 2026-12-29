import {
  PIPELINE_TOGGLE_NAMES,
  type PipelineToggle,
  WIP_DEFAULT_LIMIT,
  WIP_LIMIT_MAX,
} from "@kaneo/permissions";
import { z } from "../openapi";

const toggleShape = Object.fromEntries(
  PIPELINE_TOGGLE_NAMES.map((name) => [name, z.boolean()]),
) as Record<PipelineToggle, z.ZodBoolean>;

const wipShape = z
  .object({
    limit: z.number().int().min(1).max(WIP_LIMIT_MAX).openapi({
      description:
        "Most cards «в работе» at once in normal mode; 5 by default (TB-268).",
    }),
    mode: z.enum(["normal", "strict"]).openapi({
      description:
        "normal — the workspace limit; strict — one card until the resources and the quota recover.",
    }),
  })
  .openapi("WipSettings");

export const pipelineSettingsSchema = z
  .object({
    automation: z.boolean().openapi({
      description:
        "Master switch: off stops every automated part below without losing its value.",
    }),
    toggles: z.object(toggleShape).openapi({
      description:
        "Automated parts of the process, each enforced where it runs (API, the layer's hooks and tools).",
    }),
    wip: wipShape.openapi({
      description: `The product's WIP limit: at most N cards «в работе» (default ${WIP_DEFAULT_LIMIT}).`,
    }),
    updatedAt: z.string().nullable(),
    updatedBy: z.string().nullable(),
  })
  .openapi("PipelineSettings");

export const updatePipelineSettingsBody = z
  .object({
    automation: z.boolean().optional(),
    toggles: z.object(toggleShape).partial().strict().optional(),
    wip: wipShape.partial().strict().optional(),
  })
  .strict()
  .openapi("UpdatePipelineSettings");

export const workspaceIdParam = z.object({
  workspaceId: z
    .string()
    .min(1)
    .openapi({ param: { name: "workspaceId", in: "path" } }),
});
