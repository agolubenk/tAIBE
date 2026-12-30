import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "@/components/settings/confirm-dialog";

type ArchiveTasksModalProps = {
  open: boolean;
  disabled?: boolean;
  pending?: boolean;
  onClose: () => void;
  onConfirm: () => void;
  taskCount: number;
};

export function ArchiveTasksModal({
  open,
  disabled = false,
  pending = false,
  onClose,
  onConfirm,
  taskCount,
}: ArchiveTasksModalProps) {
  const { t } = useTranslation();
  const [shownCount, setShownCount] = useState(taskCount);
  // The count falls while the answers arrive; the question keeps its number.
  if (open && !pending && taskCount !== shownCount) setShownCount(taskCount);

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !pending) onClose();
      }}
      title={t("tasks:archive.confirmTitle", { count: shownCount })}
      description={t("tasks:archive.confirmDescription")}
      confirmLabel={t("tasks:actions.archive")}
      destructive={false}
      pending={pending}
      confirmDisabled={disabled}
      onConfirm={onConfirm}
    />
  );
}
