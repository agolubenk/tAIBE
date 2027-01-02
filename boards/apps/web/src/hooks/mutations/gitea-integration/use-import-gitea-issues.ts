import { useMutation, useQueryClient } from "@tanstack/react-query";
import importGiteaIssues from "@/fetchers/gitea-integration/import-gitea-issues";
import { invalidateMyWork } from "@/lib/invalidate-my-work";

export default function useImportGiteaIssues() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (projectId: string) => importGiteaIssues(projectId),
    // Imported issues also create labels; a failed request can follow issues
    // already persisted by earlier pages.
    onSettled: (_, __, projectId) => {
      queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
      queryClient.invalidateQueries({ queryKey: ["labels"] });
      queryClient.invalidateQueries({ queryKey: ["projects"] });
      queryClient.invalidateQueries({
        queryKey: ["gitea-integration", projectId],
      });
      invalidateMyWork(queryClient);
    },
  });
}
