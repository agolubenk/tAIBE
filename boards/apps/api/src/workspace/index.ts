import {
  grantAgentPermission,
  listAgentGrants,
  revokeAgentPermission,
} from "../agent-grants/manage";
import {
  agentGrantListSchema,
  agentGrantParam,
  agentGrantSchema,
  grantAgentPermissionBody,
  revokedAgentGrantSchema,
} from "../agent-grants/schema";
import {
  apiRouter,
  type BaseVariables,
  createRoute,
  errorResponse,
  jsonResponse,
} from "../openapi";
import { listWorkspaceProjectAccess } from "../project-access/list-workspace-project-access";
import {
  requireApiKeyScope,
  requireWorkspacePermission,
  workspacePermissionChecker,
} from "../utils/require-workspace-permission";
import {
  assertKeyReachesWorkspace,
  requestWorkspaceScope,
  scopeAllowsWorkspace,
} from "../utils/api-key-workspace-scope";
import { requireUserSession } from "../utils/require-user-session";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import getMyCapabilitiesCtrl from "./controllers/get-my-capabilities";
import getMyProjectAccessCtrl from "./controllers/get-my-project-access";
import getWorkspaceCtrl from "./controllers/get-workspace";
import getWorkspaceMembersCtrl from "./controllers/get-workspace-members";
import listWorkspacesCtrl from "./controllers/list-workspaces";
import updateMemberProjectAccessCtrl from "./controllers/update-member-project-access";
import {
  memberProjectAccessListSchema,
  memberProjectAccessSchema,
  workspaceCapabilitiesSchema,
  workspaceListSchema,
  workspaceMemberListSchema,
  workspaceSchema,
} from "./response";
import {
  updateMemberProjectAccessBody,
  workspaceIdParam,
  workspaceMemberParam,
  workspaceMembersQuery,
} from "./schema";

const listWorkspacesRoute = createRoute({
  method: "get",
  operationId: "listWorkspaces",
  path: "/",
  tags: ["Workspaces"],
  summary: "List workspaces",
  description:
    "List the workspaces where one of the caller's roles grants workspace:read, with the caller's role, sorted by name. Instance admins get every workspace they are a member of, and only those.",
  middleware: [requireApiKeyScope({ workspace: ["read"] })] as const,
  responses: {
    200: jsonResponse("The caller's workspaces", workspaceListSchema),
    403: errorResponse("The API key lacks workspace:read"),
  },
});

const getWorkspaceRoute = createRoute({
  method: "get",
  operationId: "getWorkspace",
  path: "/{workspaceId}",
  tags: ["Workspaces"],
  summary: "Get workspace",
  description:
    "Get a workspace where one of the caller's roles grants workspace:read, with the caller's role. Instance admins can get any workspace, with a null role when they are not a member.",
  middleware: [requireApiKeyScope({ workspace: ["read"] })] as const,
  request: { params: workspaceIdParam },
  responses: {
    200: jsonResponse("The workspace", workspaceSchema),
    403: errorResponse("The API key lacks workspace:read"),
    404: errorResponse(
      "Workspace not found, the caller is not a member of it, or none of their roles grants workspace:read",
    ),
  },
});

const getWorkspaceMembersRoute = createRoute({
  method: "get",
  operationId: "getWorkspaceMembers",
  path: "/{workspaceId}/members",
  tags: ["Workspaces"],
  summary: "Get workspace members",
  description:
    "Get all members of a workspace, with their role. Pass projectId to get only the members who can access that project.",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspacePermission({ workspace: ["read"] }),
  ] as const,
  request: { params: workspaceIdParam, query: workspaceMembersQuery },
  responses: {
    200: jsonResponse("List of workspace members", workspaceMemberListSchema),
    403: errorResponse("No access to the project, or missing read permission"),
    404: errorResponse(
      "Workspace not found, or project not found in this workspace",
    ),
  },
});

const getWorkspaceProjectAccessRoute = createRoute({
  method: "get",
  operationId: "getWorkspaceProjectAccess",
  path: "/{workspaceId}/project-access",
  tags: ["Workspaces"],
  summary: "Get member project access",
  description:
    "List the members who are limited to selected projects, with the projects each one can access. Everyone else in the workspace can access every project. A caller whose own access is limited only sees the projects they can access.",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspacePermission({ member: ["update"] }),
  ] as const,
  request: { params: workspaceIdParam },
  responses: {
    200: jsonResponse(
      "Members limited to selected projects",
      memberProjectAccessListSchema,
    ),
    403: errorResponse("Missing member:update permission"),
    404: errorResponse("Workspace not found"),
  },
});

const getMyProjectAccessRoute = createRoute({
  method: "get",
  operationId: "getMyProjectAccess",
  path: "/{workspaceId}/project-access/me",
  tags: ["Workspaces"],
  summary: "Get my project access",
  description:
    "Get the caller's own project access in the workspace: every project, or the selected projects they're limited to. Owners and instance admins always get every project.",
  middleware: [workspaceAccess.fromParam("workspaceId")] as const,
  request: { params: workspaceIdParam },
  responses: {
    200: jsonResponse("The caller's project access", memberProjectAccessSchema),
    404: errorResponse("Workspace not found"),
  },
});

const getMyCapabilitiesRoute = createRoute({
  method: "get",
  operationId: "getMyWorkspaceCapabilities",
  path: "/{workspaceId}/capabilities",
  tags: ["Workspaces"],
  summary: "Get my workspace capabilities",
  description:
    "Check every named workspace action for the caller in one request: which of them the caller's roles allow, narrowed by the API key's scope when one is used. Instance admins are allowed everything.",
  middleware: [workspaceAccess.fromParam("workspaceId")] as const,
  request: { params: workspaceIdParam },
  responses: {
    200: jsonResponse(
      "The caller's capabilities in the workspace",
      workspaceCapabilitiesSchema,
    ),
    404: errorResponse("Workspace not found"),
  },
});

const updateMemberProjectAccessRoute = createRoute({
  method: "put",
  operationId: "updateMemberProjectAccess",
  path: "/{workspaceId}/members/{userId}/project-access",
  tags: ["Workspaces"],
  summary: "Update member project access",
  description:
    "Give a member access to every project, or limit them to selected projects. Owners always access every project, and you can't change your own access or give access to projects you can't access yourself.",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspacePermission({ member: ["update"] }),
  ] as const,
  request: {
    params: workspaceMemberParam,
    body: {
      required: true,
      content: {
        "application/json": { schema: updateMemberProjectAccessBody },
      },
    },
  },
  responses: {
    200: jsonResponse("The member's project access", memberProjectAccessSchema),
    400: errorResponse(
      "Invalid body, the member is an owner, or a project is not in this workspace",
    ),
    403: errorResponse(
      "Missing member:update permission, changing your own access, or granting a project you can't access",
    ),
    404: errorResponse("Workspace or member not found"),
  },
});

const listAgentGrantsRoute = createRoute({
  method: "get",
  operationId: "listAgentGrants",
  path: "/{workspaceId}/agent-grants",
  tags: ["Agents"],
  summary: "List agent grants in a workspace",
  description:
    "Actions an agent may take in this workspace beyond the static agent role, one row per agent and action. A grant is only in effect while the agent is a member and its owner holds the same action here.",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireUserSession,
    requireWorkspacePermission({ task: ["assign"] }),
  ] as const,
  request: { params: workspaceIdParam },
  responses: {
    200: jsonResponse("Agent grants in the workspace", agentGrantListSchema),
    403: errorResponse(
      "A user session is required, or missing task:assign permission",
    ),
    404: errorResponse("Workspace not found"),
  },
});

const grantAgentPermissionRoute = createRoute({
  method: "put",
  operationId: "grantAgentPermission",
  path: "/{workspaceId}/agent-grants",
  tags: ["Agents"],
  summary: "Grant an action to an agent in a workspace",
  description:
    "Let one agent (a member account of role agent) take an allowlisted action in this workspace, without changing the agent role. Only task:assign can be granted, only a signed-in person with task:assign in the workspace may grant it, and the grant stays inert while the agent's owner lacks the action here.",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireUserSession,
    requireWorkspacePermission({ task: ["assign"] }),
  ] as const,
  request: {
    params: workspaceIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: grantAgentPermissionBody } },
    },
  },
  responses: {
    200: jsonResponse("The agent grant", agentGrantSchema),
    400: errorResponse("The permission cannot be granted to an agent"),
    403: errorResponse(
      "A user session is required, missing task:assign permission, or the agent's owner lacks the permission in the workspace",
    ),
    404: errorResponse(
      "Workspace not found, or no active agent with that id in the workspace",
    ),
  },
});

const revokeAgentGrantRoute = createRoute({
  method: "delete",
  operationId: "revokeAgentPermission",
  path: "/{workspaceId}/agent-grants/{agentId}/{permission}",
  tags: ["Agents"],
  summary: "Revoke an agent grant",
  description:
    "Remove an action granted to an agent in this workspace. Revoking a grant that does not exist changes nothing.",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireUserSession,
    requireWorkspacePermission({ task: ["assign"] }),
  ] as const,
  request: { params: agentGrantParam },
  responses: {
    200: jsonResponse("The revoked grant", revokedAgentGrantSchema),
    403: errorResponse(
      "A user session is required, or missing task:assign permission",
    ),
    404: errorResponse("Workspace not found"),
  },
});

const workspace = apiRouter<BaseVariables & { workspaceId: string }>()
  .openapi(listWorkspacesRoute, async (c) => {
    const scope = requestWorkspaceScope(c);
    const workspaces = await listWorkspacesCtrl(c.get("userId"));
    return c.json(
      workspaces.filter((workspace) =>
        scopeAllowsWorkspace(scope, workspace.id),
      ),
      200,
    );
  })
  .openapi(getWorkspaceRoute, async (c) => {
    const { workspaceId } = c.req.valid("param");
    assertKeyReachesWorkspace(c, workspaceId);
    return c.json(await getWorkspaceCtrl(workspaceId, c.get("userId")), 200);
  })
  .openapi(getWorkspaceMembersRoute, async (c) =>
    c.json(
      await getWorkspaceMembersCtrl({
        workspaceId: c.get("workspaceId"),
        userId: c.get("userId"),
        projectId: c.req.valid("query").projectId,
      }),
      200,
    ),
  )
  .openapi(getMyProjectAccessRoute, async (c) =>
    c.json(
      await getMyProjectAccessCtrl(c.get("workspaceId"), c.get("userId")),
      200,
    ),
  )
  .openapi(getMyCapabilitiesRoute, async (c) =>
    c.json(getMyCapabilitiesCtrl(await workspacePermissionChecker(c)), 200),
  )
  .openapi(getWorkspaceProjectAccessRoute, async (c) =>
    c.json(
      await listWorkspaceProjectAccess(c.get("workspaceId"), c.get("userId")),
      200,
    ),
  )
  .openapi(updateMemberProjectAccessRoute, async (c) => {
    const { userId } = c.req.valid("param");
    const body = c.req.valid("json");
    return c.json(
      await updateMemberProjectAccessCtrl({
        workspaceId: c.get("workspaceId"),
        actorId: c.get("userId"),
        userId,
        projectAccess: body.projectAccess,
        projectIds: body.projectIds,
      }),
      200,
    );
  })
  .openapi(listAgentGrantsRoute, async (c) =>
    c.json(await listAgentGrants(c.get("workspaceId")), 200),
  )
  .openapi(grantAgentPermissionRoute, async (c) => {
    const body = c.req.valid("json");
    return c.json(
      await grantAgentPermission({
        workspaceId: c.get("workspaceId"),
        agentId: body.agentId,
        permission: body.permission,
        grantedBy: c.get("userId"),
      }),
      200,
    );
  })
  .openapi(revokeAgentGrantRoute, async (c) => {
    const { agentId, permission } = c.req.valid("param");
    const revoked = await revokeAgentPermission({
      workspaceId: c.get("workspaceId"),
      agentId,
      permission,
    });
    return c.json({ agentId, permission, revoked }, 200);
  });

export default workspace;
