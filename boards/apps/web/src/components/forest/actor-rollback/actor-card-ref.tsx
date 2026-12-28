import { useTranslation } from "react-i18next";
import { ForestTaskLink } from "@/components/forest/forest-task-link";
import type { ActorCardRef } from "./actor-rollback-types";

// Rows of a long list the panel draws: the plan holds up to 500 edits and 200
// created cards, a run up to 2,000 failed ones, too many for a weak phone.
export const SHOWN = 20;

// A card the plan or a portion names: a link by its ref, or a note that the
// card is gone (or closed to the reader: the server leaves its ref out).
export function ActorCardRefLink({
  workspaceId,
  taskId,
  refs,
}: {
  workspaceId: string;
  taskId: string;
  refs: ReadonlyMap<string, ActorCardRef>;
}) {
  const { t } = useTranslation();
  const ref = refs.get(taskId);
  if (!ref) {
    return (
      <span className="text-muted-foreground">
        {t("workspace:forest.actorRollback.cardGone")}
      </span>
    );
  }
  return (
    <ForestTaskLink
      workspaceId={workspaceId}
      projectId={ref.projectId}
      taskId={ref.taskId}
      number={ref.number}
      title={ref.title}
    />
  );
}

export const refsById = (refs: readonly ActorCardRef[]) =>
  new Map(refs.map((ref) => [ref.taskId, ref]));
