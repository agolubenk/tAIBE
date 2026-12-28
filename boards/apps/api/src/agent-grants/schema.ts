import { responseTimestamp, z } from "../openapi";
import { AGENT_GRANTABLE_PERMISSIONS } from "./allowlist";

export const agentGrantParam = z.object({
  workspaceId: z.string(),
  agentId: z.string(),
  permission: z.string(),
});

export const grantAgentPermissionBody = z.object({
  agentId: z.string().openapi({
    description:
      "The agent user (an account of role agent) that is a member of this workspace.",
  }),
  permission: z.enum(AGENT_GRANTABLE_PERMISSIONS).openapi({
    description:
      "The action the agent may take in this workspace beyond its static role. Only task:assign can be granted.",
  }),
});

export const agentGrantSchema = z
  .object({
    agentId: z.string(),
    permission: z.string(),
    grantedBy: z.string().nullable(),
    createdAt: responseTimestamp,
  })
  .openapi("AgentGrant");

export const agentGrantListSchema = z.array(agentGrantSchema);

export const revokedAgentGrantSchema = z
  .object({
    agentId: z.string(),
    permission: z.string(),
    revoked: z.boolean(),
  })
  .openapi("RevokedAgentGrant");
