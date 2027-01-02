import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { useAutosaveQueue } from "@/components/settings/use-autosave-queue";
import useUpdateUserProfile from "@/hooks/mutations/use-update-user-profile";
import { toast } from "@/lib/toast";

type ProfileFormValues = {
  name: string;
};

type UseProfileNameAutosaveOptions = {
  name: string | undefined;
  refetchUser: () => Promise<unknown>;
};

const isSameName = (left: string, right: string) => left === right;

export function useProfileNameAutosave({
  name,
  refetchUser,
}: UseProfileNameAutosaveOptions) {
  const { t } = useTranslation();
  const { mutateAsync: updateProfile } = useUpdateUserProfile();
  const debounceTimeoutRef = useRef<NodeJS.Timeout | null>(null);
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

  const saveName = useCallback(
    async (nextName: string) => {
      await updateProfile({ name: nextName });

      form.reset({ name: nextName }, { keepValues: true });

      if (mountedRef.current) {
        await refetchUser();
      }
    },
    [updateProfile, refetchUser, form],
  );

  const { needsSave, save, markSaved } = useAutosaveQueue<string>({
    isEqual: isSameName,
    send: saveName,
    onError: (error) =>
      toast.error(
        error instanceof Error
          ? error.message
          : t("settings:informationPage.updateError"),
      ),
  });

  useEffect(() => {
    if (name === undefined) return;

    markSaved(name.trim());

    if (!form.formState.isDirty) {
      form.reset({ name });
    }
  }, [name, form, markSaved]);

  const debouncedSave = useCallback(() => {
    if (debounceTimeoutRef.current) {
      clearTimeout(debounceTimeoutRef.current);
    }

    debounceTimeoutRef.current = setTimeout(async () => {
      const normalized = form.getValues("name").trim();
      if (!needsSave(normalized)) return;
      if (await form.trigger()) {
        save(normalized);
      }
    }, 1000);
  }, [form, needsSave, save]);

  useEffect(() => {
    const subscription = form.watch(() => {
      debouncedSave();
    });

    return () => subscription.unsubscribe();
  }, [form, debouncedSave]);

  const saveRef = useRef(save);
  const needsSaveRef = useRef(needsSave);
  const formRef = useRef(form);
  saveRef.current = save;
  needsSaveRef.current = needsSave;
  formRef.current = form;

  const flushPendingSave = useCallback(async () => {
    if (debounceTimeoutRef.current) {
      clearTimeout(debounceTimeoutRef.current);
      debounceTimeoutRef.current = null;
    }

    const nextName = formRef.current.getValues("name").trim();
    if (!needsSaveRef.current(nextName)) return true;
    if (!(await formRef.current.trigger())) return false;
    return saveRef.current(nextName);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void flushPendingSave();
    };
  }, [flushPendingSave]);

  return form;
}
