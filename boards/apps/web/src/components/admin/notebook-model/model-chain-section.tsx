import { useIsMutating } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "@/components/settings/confirm-dialog";
import { SettingsCard } from "@/components/settings/settings-card";
import { SettingsNote } from "@/components/settings/settings-note";
import { SettingsSection } from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
import type { NotebookModelSettings } from "@/fetchers/admin/get-notebook-model";
import type { ModelPointPatch } from "@/fetchers/admin/update-notebook-model";
import useUpdateModelChain from "@/hooks/mutations/admin/use-update-model-chain";
import { NOTEBOOK_MODEL_MUTATION_KEY } from "@/hooks/mutations/admin/use-update-notebook-model";
import {
  CHAIN_POINTS_MAX,
  countedAtIndex,
  movePoint,
  toChainPatch,
} from "./chain-order";
import { ChainPointDialog } from "./chain-point-dialog";
import { ChainPointRow } from "./chain-point-row";

type OpenDialog =
  | { kind: "add" }
  | { kind: "edit"; id: string }
  | { kind: "remove"; id: string };

// TB-308: the points a notebook call goes to, in order. Each action saves the
// whole chain at once.
export function ModelChainSection({
  settings,
}: {
  settings: NotebookModelSettings;
}) {
  const { t } = useTranslation();
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [moved, setMoved] = useState("");
  const addRef = useRef<HTMLButtonElement>(null);
  const { mutate } = useUpdateModelChain();
  const saving =
    useIsMutating({ mutationKey: NOTEBOOK_MODEL_MUTATION_KEY }) > 0;
  const { chain } = settings;
  const points = [
    { ...settings, callsToday: settings.pointCallsToday },
    ...chain,
  ];
  const isFull = chain.length >= CHAIN_POINTS_MAX;
  // A point removed in another window closes its dialog.
  const target =
    dialog && dialog.kind !== "add"
      ? chain.find((point) => point.id === dialog.id)
      : undefined;

  const countedAt = (index: number) => {
    const first = countedAtIndex(points, index);
    return first === null ? null : first + 1;
  };

  const save = (next: ModelPointPatch[], onSuccess: () => void) =>
    mutate({ version: settings.chainVersion, chain: next }, { onSuccess });

  const onMove = (index: number, step: -1 | 1) => {
    setMoved("");
    save(toChainPatch(movePoint(chain, index, step)), () =>
      setMoved(
        t("settings:adminNotebookModel.chain.moved", {
          model: chain[index]?.model,
          position: index + step + 2,
          total: points.length,
        }),
      ),
    );
  };

  const onSavePoint = (patch: ModelPointPatch) => {
    const current = toChainPatch(chain);
    const next = patch.id
      ? current.map((point) => (point.id === patch.id ? patch : point))
      : [...current, patch];
    save(next, () => setDialog(null));
  };

  const onRemove = () => {
    if (!target) return;
    save(toChainPatch(chain.filter((point) => point !== target)), () =>
      setDialog(null),
    );
  };

  return (
    <SettingsSection
      title={t("settings:adminNotebookModel.chain.title")}
      description={t("settings:adminNotebookModel.chain.description")}
    >
      <SettingsCard>
        <ol className="divide-y divide-border" aria-busy={saving}>
          {points.map((point, index) => (
            <ChainPointRow
              key={index === 0 ? "main" : chain[index - 1]?.id}
              point={point}
              position={index + 1}
              countedAt={countedAt(index)}
              actions={
                index === 0
                  ? undefined
                  : {
                      onMove: (step) => onMove(index - 1, step),
                      onEdit: () =>
                        setDialog({ kind: "edit", id: chain[index - 1].id }),
                      onRemove: () =>
                        setDialog({ kind: "remove", id: chain[index - 1].id }),
                      isFirst: index === 1,
                      isLast: index === chain.length,
                      saving,
                    }
              }
            />
          ))}
        </ol>
        {chain.length === 0 ? (
          <p className="px-4 py-3.5 text-muted-foreground text-sm">
            {t("settings:adminNotebookModel.chain.empty")}
          </p>
        ) : null}
      </SettingsCard>
      <div className="flex justify-end">
        <Button
          ref={addRef}
          size="sm"
          variant="outline"
          disabled={isFull}
          onClick={() => setDialog({ kind: "add" })}
        >
          <PlusIcon aria-hidden="true" />
          {t("settings:adminNotebookModel.chain.add")}
        </Button>
      </div>
      {isFull ? (
        <SettingsNote>
          {t("settings:adminNotebookModel.chain.full", {
            max: CHAIN_POINTS_MAX,
          })}
        </SettingsNote>
      ) : null}
      <p className="sr-only" role="status">
        {moved}
      </p>
      {dialog?.kind === "add" || (dialog?.kind === "edit" && target) ? (
        <ChainPointDialog
          key={dialog.kind === "add" ? "add" : dialog.id}
          point={target ?? null}
          canStoreKey={settings.canStoreKey}
          saving={saving}
          onSave={onSavePoint}
          onClose={() => setDialog(null)}
        />
      ) : null}
      <ConfirmDialog
        open={dialog?.kind === "remove" && target !== undefined}
        onOpenChange={(open) => {
          if (!open && !saving) setDialog(null);
        }}
        title={t("settings:adminNotebookModel.chain.removeTitle", {
          model: target?.model,
        })}
        description={t("settings:adminNotebookModel.chain.removeDescription")}
        confirmLabel={t("common:actions.remove")}
        pending={saving}
        onConfirm={onRemove}
        // The row that held the focus is gone.
        finalFocus={() => addRef.current ?? true}
      />
    </SettingsSection>
  );
}
