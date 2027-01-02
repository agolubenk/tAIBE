import { useMutation, useQueryClient } from "@tanstack/react-query";
import importGiteaIssues from "@/fetchers/gitea-integration/import-gitea-issues";
import { findProjectWorkspaceId } from "@/lib/find-project-workspace";
import { invalidateMyWork } from "@/lib/invalidate-my-work";

export default function useImportGiteaIssues() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (projectId: string) => importGiteaIssues(projectId),
    // A failed request can follow issues already persisted by earlier pages.
    onSettled: (_, __, projectId) => {
      queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
      const workspaceId = findProjectWorkspaceId(queryClient, projectId);
      queryClient.invalidateQueries({
        queryKey: workspaceId ? ["labels", workspaceId] : ["labels"],
      });
    },
    onSuccess: (_, projectId) => {
      const workspaceId = findProjectWorkspaceId(queryClient, projectId);
      queryClient.invalidateQueries({
        queryKey: workspaceId ? ["projects", workspaceId] : ["projects"],
      });
      queryClient.invalidateQueries({
        queryKey: ["gitea-integration", projectId],
      });
      invalidateMyWork(queryClient);
    },
  });
}
