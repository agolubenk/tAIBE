import {
  ArrowDownIcon,
  ArrowUpIcon,
  PencilIcon,
  Trash2Icon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { RowActionsMenu } from "@/components/settings/row-actions-menu";
import { SettingsRow } from "@/components/settings/settings-row";
import { StatusBadge } from "@/components/settings/status-badge";
import { Button } from "@/components/ui/button";
import type { NotebookModelSettings } from "@/fetchers/admin/get-notebook-model";
import { isOpenRouter, urlHost } from "./api-address";
import { MODEL_KEY_TONE, modelKeyStatus } from "./model-key-status";

type RowPoint = Pick<
  NotebookModelSettings,
  | "baseUrl"
  | "model"
  | "models"
  | "hasKey"
  | "keySource"
  | "keyUnreadable"
  | "callsToday"
  | "failsSinceStart"
>;

export type ChainPointActions = {
  onMove: (step: -1 | 1) => void;
  onEdit: () => void;
  onRemove: () => void;
  isFirst: boolean;
  isLast: boolean;
  saving: boolean;
};

type ChainPointRowProps = {
  point: RowPoint;
  position: number;
  // The position of the earlier point this one's calls are counted for.
  countedAt: number | null;
  // Left out for the main point: it is edited above and always goes first.
  actions?: ChainPointActions;
};

export function ChainPointRow({
  point,
  position,
  countedAt,
  actions,
}: ChainPointRowProps) {
  const { t } = useTranslation();
  const status = modelKeyStatus(point);
  const model = point.model ?? t("settings:adminNotebookModel.chain.noModel");

  return (
    <li>
      <SettingsRow
        icon={<span className="font-medium text-xs">{position}</span>}
        title={
          // Whole on a phone too: names differ in their last part.
          <span className="block whitespace-normal break-all" title={model}>
            {model}
          </span>
        }
        badge={
          <StatusBadge tone={MODEL_KEY_TONE[status]}>
            {t(`settings:adminNotebookModel.chain.keyStatus.${status}`)}
          </StatusBadge>
        }
        description={
          <>
            <span className="block break-words">
              {actions
                ? urlHost(point.baseUrl)
                : t("settings:adminNotebookModel.chain.main", {
                    host: urlHost(point.baseUrl),
                  })}
            </span>
            {isOpenRouter(point.baseUrl) && point.models.length > 0 ? (
              <span className="block break-words">
                {t("settings:adminNotebookModel.chain.fallbacks", {
                  models: point.models.join(", "),
                })}
              </span>
            ) : null}
            <span className="block">
              {countedAt === null
                ? t("settings:adminNotebookModel.chain.calls", {
                    count: point.callsToday,
                  })
                : t("settings:adminNotebookModel.chain.countedAt", {
                    position: countedAt,
                  })}
              {point.failsSinceStart > 0
                ? ` · ${t("settings:adminNotebookModel.chain.fails", { fails: point.failsSinceStart })}`
                : null}
            </span>
            {point.model && point.hasKey ? null : (
              <span className="block">
                {t("settings:adminNotebookModel.chain.skipped")}
              </span>
            )}
          </>
        }
      >
        {actions ? <PointActions model={model} {...actions} /> : null}
      </SettingsRow>
    </li>
  );
}

function PointActions({
  model,
  onMove,
  onEdit,
  onRemove,
  isFirst,
  isLast,
  saving,
}: ChainPointActions & { model: string }) {
  const { t } = useTranslation();
  // aria-disabled, not disabled: a disabled button drops the keyboard focus,
  // and the next press would have to find the row again.
  const move = (step: -1 | 1, atEnd: boolean) => ({
    size: "icon-sm" as const,
    variant: "ghost" as const,
    className: "text-muted-foreground aria-disabled:opacity-40",
    "aria-disabled": atEnd || saving,
    onClick: () => {
      if (!atEnd && !saving) onMove(step);
    },
  });

  return (
    <>
      <Button
        {...move(-1, isFirst)}
        aria-label={t("settings:adminNotebookModel.chain.moveUp", { model })}
      >
        <ArrowUpIcon aria-hidden="true" />
      </Button>
      <Button
        {...move(1, isLast)}
        aria-label={t("settings:adminNotebookModel.chain.moveDown", { model })}
      >
        <ArrowDownIcon aria-hidden="true" />
      </Button>
      <RowActionsMenu
        label={t("settings:adminNotebookModel.chain.actions", { model })}
        actions={[
          {
            id: "edit",
            label: t("settings:adminNotebookModel.chain.edit"),
            icon: PencilIcon,
            onSelect: onEdit,
            disabled: saving,
          },
          {
            id: "remove",
            label: t("common:actions.remove"),
            icon: Trash2Icon,
            onSelect: onRemove,
            destructive: true,
            disabled: saving,
          },
        ]}
      />
    </>
  );
}
