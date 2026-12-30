import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { rollbackBoardReorder } from "@/components/kanban-board/apply-reorder";
import { moveBoardTask } from "@/components/kanban-board/move-task";
import { selectReorderBoard } from "@/components/kanban-board/select-reorder-board";
import reorderTasks, { type TaskReorder } from "@/fetchers/task/reorder-tasks";
import { markBoardCacheChanged } from "@/lib/board-cache-version";
import { refusalWords } from "@/lib/forest-refusal";
import { invalidateMyWork } from "@/lib/invalidate-my-work";
import { toast } from "@/lib/toast";
import useProjectStore from "@/store/project";
import type { ProjectWithTasks } from "@/types/project";

type UseBoardReorderOptions = {
  projectId: string;
  isAutomaticallySorted?: boolean;
  disabled?: boolean;
};

export function useBoardReorder({
  projectId,
  isAutomaticallySorted = false,
  disabled = false,
}: UseBoardReorderOptions) {
  const queryClient = useQueryClient();
  const { project: storedProject, setProject } = useProjectStore();
  const { t } = useTranslation();
  const { mutate: reorder, isPending: isReordering } = useMutation({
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
      void queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
    },
  });

  const isDropBlocked = () =>
    disabled ||
    isReordering ||
    queryClient.getQueryState(["tasks", projectId])?.fetchStatus === "fetching";

  const commitMove = (
    activeId: string,
    overId: string,
    insertAfterTarget?: boolean,
  ) => {
    if (isDropBlocked()) return;
    const canonical = selectReorderBoard(
      projectId,
      activeId,
      queryClient.getQueryData<ProjectWithTasks>(["tasks", projectId]),
      storedProject,
    );
    if (!canonical) return;

    const moved =
      insertAfterTarget === undefined
        ? moveBoardTask(canonical, activeId, overId, isAutomaticallySorted)
        : moveBoardTask(canonical, activeId, overId, false, insertAfterTarget);
    if (!moved || !moved.tasks.length) return;
    for (const task of moved.tasks)
      markBoardCacheChanged(queryClient, projectId, task.id);
    setProject(moved.project);
    queryClient.setQueryData(["tasks", projectId], moved.project);
    reorder({
      projectId,
      tasks: moved.tasks,
      expectedTasks: moved.expectedTasks,
      previousBoard: canonical,
    });
  };

  return { commitMove, isDropBlocked };
}
