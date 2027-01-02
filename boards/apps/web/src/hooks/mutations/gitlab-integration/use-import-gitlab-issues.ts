import { useMutation, useQueryClient } from "@tanstack/react-query";
import importGitlabIssues from "@/fetchers/gitlab-integration/import-gitlab-issues";
import { invalidateMyWork } from "@/lib/invalidate-my-work";

export default function useImportGitlabIssues() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (projectId: string) => importGitlabIssues(projectId),
    // Imported issues also create labels; a failed request can follow issues
    // already persisted by earlier pages.
    onSettled: (_, __, projectId) => {
      queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
      queryClient.invalidateQueries({ queryKey: ["labels"] });
      queryClient.invalidateQueries({ queryKey: ["projects"] });
      queryClient.invalidateQueries({
        queryKey: ["gitlab-integration", projectId],
      });
      invalidateMyWork(queryClient);
    },
  });
}
