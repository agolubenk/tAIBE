import { useMutation, useQueryClient } from "@tanstack/react-query";
import importTasks, { type TaskToImport } from "@/fetchers/task/import-tasks";

import { invalidateMyWork } from "@/lib/invalidate-my-work";

export const importTasksMutationKey = (projectId: string) =>
  ["task", "import", projectId] as const;

const useImportTasks = (projectId: string) => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: importTasksMutationKey(projectId),
    mutationFn: ({
      projectId,
      tasks,
    }: {
      projectId: string;
      tasks: TaskToImport[];
    }) => importTasks(projectId, tasks),
    onSuccess: () => {
      invalidateMyWork(queryClient);
      void queryClient.invalidateQueries({ queryKey: ["projects"] });
    },
  });
};

export default useImportTasks;
