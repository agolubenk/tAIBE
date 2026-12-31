import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { StarterProject } from "@/lib/onboarding/create-starter-project";
import { ReadySummaryRow } from "./ready-summary-row";

type ReadyStepProps = {
  workspaceName: string;
  project: StarterProject | null;
  requestedTaskCount: number;
  invitedCount: number;
  opening: boolean;
  onOpen: () => void;
};

export function ReadyStep({
  workspaceName,
  project,
  requestedTaskCount,
  invitedCount,
  opening,
  onOpen,
}: ReadyStepProps) {
  const { t } = useTranslation();
  const missingTasks = project ? requestedTaskCount - project.taskCount : 0;

  return (
    <div className="flex flex-col gap-6">
      <ul className="flex flex-col rounded-xl border border-border dark:bg-input/16">
        <ReadySummaryRow
          label={t("auth:onboarding.ready.workspace")}
          value={workspaceName}
        />
        {project ? (
          <ReadySummaryRow
            label={t("auth:onboarding.ready.project")}
            value={
              project.taskCount > 0
                ? t("auth:onboarding.ready.projectValue", {
                    name: project.projectName,
                    count: project.taskCount,
                  })
                : project.projectName
            }
          />
        ) : null}
        {invitedCount > 0 ? (
          <ReadySummaryRow
            label={t("auth:onboarding.ready.invitations")}
            value={t("auth:onboarding.ready.invitationsValue", {
              count: invitedCount,
            })}
          />
        ) : null}
      </ul>
      {project ? (
        missingTasks > 0 ? (
          <p className="text-muted-foreground text-sm">
            {t("auth:onboarding.ready.tasksCreated", {
              created: project.taskCount,
              total: requestedTaskCount,
            })}
          </p>
        ) : null
      ) : (
        <p className="text-destructive text-sm">
          {t("auth:onboarding.ready.projectFailed")}
        </p>
      )}
      <Button
        size="lg"
        className="self-start"
        autoFocus
        disabled={opening}
        onClick={onOpen}
      >
        {t("auth:onboarding.ready.open", { name: workspaceName })}
      </Button>
    </div>
  );
}
