import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import useUpdateUserProfile from "@/hooks/mutations/use-update-user-profile";
import { toast } from "@/lib/toast";

type ProfileFormValues = {
  name: string;
};

type UseProfileNameAutosaveOptions = {
  name: string | undefined;
  refetchUser: () => Promise<unknown>;
};

export function useProfileNameAutosave({
  name,
  refetchUser,
}: UseProfileNameAutosaveOptions) {
  const { t } = useTranslation();
  const { mutateAsync: updateProfile } = useUpdateUserProfile();
  const debounceTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const isSavingRef = useRef(false);
  const inFlightNameRef = useRef<string | null>(null);
  const queuedSaveRef = useRef<ProfileFormValues | null>(null);
  const lastSavedRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const schema = useMemo(
    () =>
      z.object({
        name: z
          .string()
          .min(1, t("settings:informationPage.validation.nameRequired"))
          .min(2, t("settings:informationPage.validation.nameShort")),
      }),
    [t],
  );

  const form = useForm<ProfileFormValues>({
    resolver: standardSchemaResolver(schema),
    mode: "onChange",
    defaultValues: { name: name || "" },
  });

  useEffect(() => {
    if (name === undefined) return;

    lastSavedRef.current = name.trim();

    if (!form.formState.isDirty) {
      form.reset({ name });
    }
  }, [name, form]);

  const saveName = useCallback(
    async (data: ProfileFormValues, options?: { mutationOnly?: boolean }) => {
      const nextName = data.name.trim();

      if (lastSavedRef.current === nextName) return;

      if (isSavingRef.current) {
        queuedSaveRef.current = data;
        return;
      }

      const nextName = data.name.trim();

      if (lastSavedRef.current === nextName) return;

      isSavingRef.current = true;
      inFlightNameRef.current = nextName;

      try {
        await updateProfile({ name: nextName });

        form.reset({ name: nextName }, { keepValues: true });
        lastSavedRef.current = nextName;

        if (!options?.mutationOnly && mountedRef.current) {
          await refetchUser();
        }
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : t("settings:informationPage.updateError"),
        );
      } finally {
        isSavingRef.current = false;
        inFlightNameRef.current = null;

        if (queuedSaveRef.current) {
          const queuedData = queuedSaveRef.current;
          queuedSaveRef.current = null;
          await saveName(queuedData, options);
        }
      }
    },
    [t, updateProfile, refetchUser, form],
  );

  const debouncedSave = useCallback(() => {
    if (debounceTimeoutRef.current) {
      clearTimeout(debounceTimeoutRef.current);
    }

    debounceTimeoutRef.current = setTimeout(async () => {
      if (await form.trigger()) {
        saveName(form.getValues());
      }
    }, 1000);
  }, [form, saveName]);

  useEffect(() => {
    const subscription = form.watch(() => {
      debouncedSave();
    });

    return () => subscription.unsubscribe();
  }, [form, debouncedSave]);

  const saveNameRef = useRef(saveName);
  const formRef = useRef(form);
  saveNameRef.current = saveName;
  formRef.current = form;

  const flushPendingSave = useCallback(
    async (options?: { mutationOnly?: boolean }) => {
      if (debounceTimeoutRef.current) {
        clearTimeout(debounceTimeoutRef.current);
        debounceTimeoutRef.current = null;
      }

      if (!formRef.current.formState.isDirty) return;
      const nextName = formRef.current.getValues().name.trim();
      if (
        lastSavedRef.current === nextName ||
        inFlightNameRef.current === nextName
      ) {
        return;
      }
      if (!(await formRef.current.trigger())) return;

      await saveNameRef.current(formRef.current.getValues(), options);
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void flushPendingSave({ mutationOnly: true });
    };
  }, [flushPendingSave]);

  return form;
}
