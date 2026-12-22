import { useTranslation } from "react-i18next";
import { getPriorityLabel, getStatusLabel } from "@/lib/i18n/domain";

type ApprovalSummaryProps = {
  action: string;
  params: Record<string, string> | null;
};

// What the agent asks the owner to allow, in words.
export function ApprovalSummary({ action, params }: ApprovalSummaryProps) {
  const { t } = useTranslation();
  switch (action) {
    case "close_task":
      // TB-108: a batch names its cards; each goes to its project's final column.
      if (params?.taskIds) {
        return (
          <>
            {t("workspace:forest.approvals.action.closeTasks", {
              count: params.taskIds.split(",").filter(Boolean).length,
              keys: (params.keys ?? "").split(",").filter(Boolean).join(", "),
            })}
          </>
        );
      }
      return (
        <>
          {t("workspace:forest.approvals.action.closeTask", {
            status: params?.status ? getStatusLabel(params.status) : "—",
          })}
        </>
      );
    case "reopen_task":
      return (
        <>
          {t("workspace:forest.approvals.action.reopenTask", {
            status: params?.status ? getStatusLabel(params.status) : "—",
          })}
        </>
      );
    case "set_priority":
      return (
        <>
          {t("workspace:forest.approvals.action.setPriority", {
            priority: params?.priority
              ? getPriorityLabel(params.priority)
              : "—",
          })}
        </>
      );
    case "create_label":
      return (
        <>
          {t("workspace:forest.approvals.action.createLabel", {
            name: params?.name ?? "—",
            count: (params?.taskIds ?? "").split(",").filter(Boolean).length,
          })}
        </>
      );
    case "attach_label":
      return (
        <>
          {t("workspace:forest.approvals.action.attachLabel", {
            name: params?.labelName ?? "—",
            count: (params?.taskIds ?? "").split(",").filter(Boolean).length,
          })}
        </>
      );
    case "set_assignee":
      return (
        <>
          {t("workspace:forest.approvals.action.setAssignee", {
            name: params?.userName ?? params?.userId ?? "—",
          })}
        </>
      );
    case "set_permanence":
      // TB-45 rule 2: the owner allows a category; "" takes it off. The
      // asked params are under the summary (ApprovalParams) and in the owner
      // queue item.
      return (
        <>
          {params?.permanence
            ? t("workspace:forest.approvals.action.setPermanence", {
                category: t(
                  `tasks:card.permanence.category.${params.permanence}`,
                  { defaultValue: params.permanence },
                ),
              })
            : t("workspace:forest.approvals.action.clearPermanence")}
        </>
      );
    case "fell_tree":
      return <>{t("workspace:forest.approvals.action.fellTree")}</>;
    case "fell_sector":
      return <>{t("workspace:forest.approvals.action.fellSector")}</>;
    default:
      return <>{action}</>;
  }
}
