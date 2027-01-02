import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { useAutosaveQueue } from "@/components/settings/use-autosave-queue";
import { createProjectFormSchema } from "@/components/settings/project-general/create-project-form-schema";
import {
  getProjectFieldChanges,
  type NormalizedProjectValues,
  normalizeProjectValues,
  type ProjectFormValues,
} from "@/components/settings/project-general/project-form-values";
import useUpdateProject from "@/hooks/mutations/project/use-update-project";
import { toast } from "@/lib/toast";
import type { ProjectWithTasks } from "@/types/project";

type UseProjectAutosaveOptions = {
  project: ProjectWithTasks | undefined;
  workspaceId: string | undefined;
  canEdit: boolean;
};

const isSameProject = (
  left: NormalizedProjectValues,
  right: NormalizedProjectValues,
) =>
  left.name === right.name &&
  left.slug === right.slug &&
  left.description === right.description &&
  left.icon === right.icon;

export function useProjectAutosave({
  project,
  workspaceId,
  canEdit,
}: UseProjectAutosaveOptions) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { mutateAsync: updateProject } = useUpdateProject();
  const schema = useMemo(() => createProjectFormSchema(t), [t]);
  const debounceTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  const form = useForm<ProjectFormValues>({
    resolver: standardSchemaResolver(schema),
    mode: "onChange",
    defaultValues: {
      name: project?.name || "",
      slug: project?.slug || "",
      description: project?.description || "",
      icon: project?.icon || "Layout",
    },
  });

  const saveProject = useCallback(
    async (
      data: NormalizedProjectValues,
      previous: NormalizedProjectValues | null,
    ): Promise<void> => {
      if (!project?.id) return;

      const changes = getProjectFieldChanges(previous, data);

      await updateProject({
        id: project.id,
        name: changes.name ? data.name : project.name,
        slug: changes.slug ? data.slug : project.slug,
        description: changes.description
          ? data.description
          : (project.description ?? ""),
        icon: changes.icon ? data.icon : (project.icon ?? "Layout"),
      });

      form.reset(data, { keepDirty: false });

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["projects"] }),
        queryClient.invalidateQueries({
          queryKey: ["projects", workspaceId],
        }),
        queryClient.invalidateQueries({
          queryKey: ["projects", workspaceId, project.id],
        }),
      ]);
    },
    [
      project?.id,
      project?.name,
      project?.slug,
      project?.description,
      project?.icon,
      updateProject,
      queryClient,
      workspaceId,
      form,
    ],
  );

  const { needsSave, save, markSaved } =
    useAutosaveQueue<NormalizedProjectValues>({
      isEqual: isSameProject,
      send: saveProject,
      onError: (error) =>
        toast.error(
          error instanceof Error
            ? error.message
            : t("settings:projectGeneral.toastUpdateError"),
        ),
    });

  useEffect(() => {
    if (!project) return;

    const nextValues = {
      name: project.name || "",
      slug: project.slug || "",
      description: project.description || "",
      icon: project.icon || "Layout",
    };
    markSaved(normalizeProjectValues(nextValues));

    if (form.formState.isDirty) return;

    form.reset(nextValues, {
      keepDirty: false,
      keepTouched: false,
      keepIsValid: true,
    });
  }, [project, form, markSaved]);

  const saveProjectRef = useRef(save);
  const needsSaveRef = useRef(needsSave);
  const formRef = useRef(form);
  const projectIdRef = useRef(project?.id);
  saveProjectRef.current = save;
  needsSaveRef.current = needsSave;
  formRef.current = form;
  projectIdRef.current = project?.id;

  const debouncedSave = useCallback(() => {
    if (debounceTimeoutRef.current) {
      clearTimeout(debounceTimeoutRef.current);
    }

    debounceTimeoutRef.current = setTimeout(async () => {
      if (!project?.id) return;
      const normalized = normalizeProjectValues(form.getValues());
      if (!needsSave(normalized)) return;
      if (await form.trigger()) {
        save(normalized);
      }
    }, 800);
  }, [project?.id, form, needsSave, save]);

  useEffect(() => {
    if (!canEdit) return;
    const subscription = form.watch(() => {
      debouncedSave();
    });

    return () => subscription.unsubscribe();
  }, [form, debouncedSave, canEdit]);

  const flushPendingSave = useCallback(async () => {
    if (debounceTimeoutRef.current) {
      clearTimeout(debounceTimeoutRef.current);
      debounceTimeoutRef.current = null;
    }

    if (!projectIdRef.current) return true;

    const latest = normalizeProjectValues(formRef.current.getValues());
    if (!needsSaveRef.current(latest)) return true;

    const isValid = await formRef.current.trigger();
    if (!isValid) return false;

    return saveProjectRef.current(latest);
  }, []);

  useEffect(() => {
    return () => {
      void flushPendingSave();
    };
  }, [flushPendingSave]);

  return { form, flushPendingSave };
}
