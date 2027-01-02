import type { QueryClient } from "@tanstack/react-query";

export function findProjectWorkspaceId(
  client: QueryClient,
  projectId: string,
): string | undefined {
  for (const query of client
    .getQueryCache()
    .findAll({ queryKey: ["projects"] })) {
    const workspaceId = query.queryKey[1];
    if (typeof workspaceId !== "string") continue;
    const data = query.state.data;
    if (
      Array.isArray(data) &&
      data.some(
        (project: { id?: unknown } | undefined) => project?.id === projectId,
      )
    )
      return workspaceId;
    if (query.queryKey[2] === projectId) return workspaceId;
  }
  return undefined;
}
