import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { rollbackBoardReorder } from "@/components/kanban-board/apply-reorder";
import reorderTasks, { type TaskReorder } from "@/fetchers/task/reorder-tasks";
import { refusalWords } from "@/lib/forest-refusal";
import { invalidateMyWork } from "@/lib/invalidate-my-work";
import { toast } from "@/lib/toast";
import useProjectStore from "@/store/project";
import type { ProjectWithTasks } from "@/types/project";

export function useReorderTasks(projectId: string) {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { setProject } = useProjectStore();

  return useMutation({
    mutationFn: ({
      previousBoard: _previousBoard,
      ...request
    }: TaskReorder & { previousBoard: ProjectWithTasks }) =>
      reorderTasks(request),
    onMutate: (variables) => ({ previousBoard: variables.previousBoard }),
    onSuccess: (_result, variables) => {
      if (variables.tasks.some((task) => task.status !== undefined)) {
        invalidateMyWork(queryClient);
        void queryClient.invalidateQueries({ queryKey: ["projects"] });
      }
      void queryClient.invalidateQueries({
        queryKey: ["tasks", variables.projectId],
      });
      for (const task of variables.tasks)
        void queryClient.invalidateQueries({ queryKey: ["task", task.id] });
    },
    onError: (error, variables, context) => {
      const previous = context?.previousBoard;
      if (previous) {
        const current = queryClient.getQueryData<ProjectWithTasks>([
          "tasks",
          variables.projectId,
        ]);
        const restored = current
          ? rollbackBoardReorder(current, previous, variables.tasks)
          : null;
        if (restored) {
          queryClient.setQueryData(["tasks", variables.projectId], restored);
          if (useProjectStore.getState().project?.id === variables.projectId)
            setProject(restored);
        }
      }
      // The drag is rolled back; a permanent question names why (TB-45 rule 1).
      toast.error(refusalWords(error, t) ?? t("tasks:board.reorderFailed"));
      void queryClient.invalidateQueries({
        queryKey: ["tasks", projectId],
      });
    },
  });
}
