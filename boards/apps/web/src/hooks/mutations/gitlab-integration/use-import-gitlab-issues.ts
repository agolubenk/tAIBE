import { useMutation, useQueryClient } from "@tanstack/react-query";
import importGitlabIssues from "@/fetchers/gitlab-integration/import-gitlab-issues";
import { findProjectWorkspaceId } from "@/lib/find-project-workspace";
import { invalidateMyWork } from "@/lib/invalidate-my-work";

export default function useImportGitlabIssues() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (projectId: string) => importGitlabIssues(projectId),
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
        queryKey: ["gitlab-integration", projectId],
      });
      invalidateMyWork(queryClient);
    },
  });
}
