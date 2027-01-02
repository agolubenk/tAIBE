import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { useAutosaveQueue } from "@/components/settings/use-autosave-queue";
import { createWorkspaceFormSchema } from "@/components/settings/workspace-general/create-workspace-form-schema";
import {
  type NormalizedWorkspaceValues,
  normalizeWorkspaceValues,
  type WorkspaceFormValues,
} from "@/components/settings/workspace-general/workspace-form-values";
import useUpdateWorkspace from "@/hooks/mutations/workspace/use-update-workspace";
import { toast } from "@/lib/toast";

type UseWorkspaceAutosaveOptions = {
  workspaceId: string | undefined;
  name: string | undefined;
  description: string;
  canEdit: boolean;
};

const isSameWorkspace = (
  left: NormalizedWorkspaceValues,
  right: NormalizedWorkspaceValues,
) => left.name === right.name && left.description === right.description;

export function useWorkspaceAutosave({
  workspaceId,
  name,
  description,
  canEdit,
}: UseWorkspaceAutosaveOptions) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { mutateAsync: updateWorkspace } = useUpdateWorkspace();
  const schema = useMemo(() => createWorkspaceFormSchema(t), [t]);
  const debounceTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  const form = useForm<WorkspaceFormValues>({
    resolver: standardSchemaResolver(schema),
    mode: "onChange",
    defaultValues: { name: name || "", description },
  });

  const saveWorkspace = useCallback(
    async (
      data: NormalizedWorkspaceValues,
      previous: NormalizedWorkspaceValues | null,
    ) => {
      if (!workspaceId) return;

      const nameChanged = previous?.name !== data.name;
      const descriptionChanged = previous?.description !== data.description;

      await updateWorkspace({
        workspaceId,
        ...(nameChanged ? { name: data.name } : {}),
        ...(descriptionChanged ? { description: data.description } : {}),
      });

      form.reset(data, { keepDirty: false });

      await queryClient.invalidateQueries({
        queryKey: ["active-organization"],
      });
    },
    [workspaceId, updateWorkspace, queryClient, form],
  );

  const { needsSave, save, markSaved } =
    useAutosaveQueue<NormalizedWorkspaceValues>({
      isEqual: isSameWorkspace,
      send: saveWorkspace,
      onError: (error) =>
        toast.error(
          error instanceof Error
            ? error.message
            : t("settings:workspaceGeneral.toastUpdateError"),
        ),
    });

  useEffect(() => {
    if (!workspaceId) return;

    const nextValues = { name: name || "", description };
    markSaved(normalizeWorkspaceValues(nextValues));

    if (!form.formState.isDirty) {
      form.reset(nextValues);
    }
  }, [workspaceId, name, description, form, markSaved]);

  const debouncedSave = useCallback(() => {
    if (debounceTimeoutRef.current) {
      clearTimeout(debounceTimeoutRef.current);
    }

    debounceTimeoutRef.current = setTimeout(async () => {
      if (!workspaceId) return;
      const normalized = normalizeWorkspaceValues(form.getValues());
      if (!needsSave(normalized)) return;
      if (await form.trigger()) {
        save(normalized);
      }
    }, 1000);
  }, [workspaceId, form, needsSave, save]);

  useEffect(() => {
    if (!canEdit) return;
    const subscription = form.watch(() => {
      debouncedSave();
    });

    return () => subscription.unsubscribe();
  }, [form, debouncedSave, canEdit]);

  useEffect(() => {
    return () => {
      if (debounceTimeoutRef.current) {
        clearTimeout(debounceTimeoutRef.current);
      }
    };
  }, []);

  return form;
}
