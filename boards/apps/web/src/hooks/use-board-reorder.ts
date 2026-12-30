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

export function useBoardReorder(project: ProjectWithTasks | null | undefined) {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { project: storedProject, setProject } = useProjectStore();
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
      void queryClient.invalidateQueries({
        queryKey: ["tasks", variables.projectId],
      });
    },
  });

  const commitMove = (
    activeId: string,
    overId: string,
    options: { appendOnly?: boolean; insertAfterTarget?: boolean } = {},
  ) => {
    if (!project?.columns) return;
    const canonical = selectReorderBoard(
      project.id,
      activeId,
      queryClient.getQueryData<ProjectWithTasks>(["tasks", project.id]),
      storedProject,
    );
    if (!canonical) return;
    const moved =
      options.insertAfterTarget === undefined
        ? moveBoardTask(
            canonical,
            activeId,
            overId,
            options.appendOnly ?? false,
          )
        : moveBoardTask(
            canonical,
            activeId,
            overId,
            false,
            options.insertAfterTarget,
          );
    if (!moved || !moved.tasks.length) return;
    for (const task of moved.tasks)
      markBoardCacheChanged(queryClient, project.id, task.id);
    setProject(moved.project);
    queryClient.setQueryData(["tasks", project.id], moved.project);
    reorder({
      projectId: project.id,
      tasks: moved.tasks,
      expectedTasks: moved.expectedTasks,
      previousBoard: canonical,
    });
  };

  return { commitMove, isReordering };
}
