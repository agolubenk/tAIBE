import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { useMemo } from "react";
import { useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import type { ModelPointPatch } from "@/fetchers/admin/update-notebook-model";
import { isOpenRouter, urlOrigin } from "./api-address";
import {
  type ChainPoint,
  type ChainPointValues,
  createChainPointSchema,
  hasStoredKey,
  toChainPointValues,
  toPointPatch,
} from "./chain-point-values";

type ChainPointDialogProps = {
  // null adds a point.
  point: ChainPoint | null;
  canStoreKey: boolean;
  saving: boolean;
  onSave: (patch: ModelPointPatch) => void;
  onClose: () => void;
};

const FIELDS = [
  { name: "baseUrl", type: "text", inputMode: "url" },
  { name: "model", type: "text", inputMode: "text" },
  { name: "models", type: "text", inputMode: "text" },
  { name: "key", type: "password", inputMode: "text" },
] as const;

// Mounted per opening, so a typed key lives only while the dialog is open.
export function ChainPointDialog({
  point,
  canStoreKey,
  saving,
  onSave,
  onClose,
}: ChainPointDialogProps) {
  const { t } = useTranslation();
  const schema = useMemo(() => createChainPointSchema(t, point), [t, point]);
  const form = useForm<ChainPointValues>({
    resolver: standardSchemaResolver(schema),
    defaultValues: toChainPointValues(point),
  });
  const baseUrl = form.watch("baseUrl");
  const openRouter = isOpenRouter(baseUrl);
  const removeKey = form.watch("removeKey");

  const hint = (name: (typeof FIELDS)[number]["name"]) => {
    if (name !== "key") {
      return t(`settings:adminNotebookModel.chain.form.${name}.hint`);
    }
    if (!canStoreKey)
      return t("settings:adminNotebookModel.key.noEncryptionKey");
    return point &&
      hasStoredKey(point) &&
      urlOrigin(baseUrl.trim()) === urlOrigin(point.baseUrl)
      ? t("settings:adminNotebookModel.chain.form.key.keepHint")
      : t("settings:adminNotebookModel.chain.form.key.hint");
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <Form {...form}>
          <form
            className="contents"
            noValidate
            onSubmit={form.handleSubmit((values) =>
              onSave(toPointPatch(values, point)),
            )}
          >
            <DialogHeader>
              <DialogTitle>
                {point
                  ? t("settings:adminNotebookModel.chain.form.editTitle")
                  : t("settings:adminNotebookModel.chain.form.addTitle")}
              </DialogTitle>
              <DialogDescription>
                {point
                  ? t("settings:adminNotebookModel.chain.form.editDescription")
                  : t("settings:adminNotebookModel.chain.form.addDescription")}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="flex flex-col gap-4">
                {FIELDS.filter(
                  ({ name }) => name !== "models" || openRouter,
                ).map(({ name, type, inputMode }) => (
                  <FormField
                    key={name}
                    control={form.control}
                    name={name}
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>
                          {t(
                            `settings:adminNotebookModel.chain.form.${name}.label`,
                          )}
                        </FormLabel>
                        <FormControl>
                          <Input
                            type={type}
                            inputMode={inputMode}
                            autoComplete="off"
                            spellCheck={false}
                            {...field}
                            disabled={
                              saving ||
                              (name === "key" && (!canStoreKey || removeKey))
                            }
                          />
                        </FormControl>
                        <FormDescription className="text-xs">
                          {hint(name)}
                        </FormDescription>
                        <FormMessage className="text-xs" />
                      </FormItem>
                    )}
                  />
                ))}
                {hasStoredKey(point) ? (
                  <FormField
                    control={form.control}
                    name="removeKey"
                    render={({ field }) => (
                      <FormItem className="flex items-center gap-2 space-y-0">
                        <FormControl>
                          <Checkbox
                            checked={field.value}
                            onCheckedChange={(checked) =>
                              field.onChange(checked === true)
                            }
                            disabled={saving}
                          />
                        </FormControl>
                        <FormLabel>
                          {t(
                            "settings:adminNotebookModel.chain.form.removeKey",
                          )}
                        </FormLabel>
                      </FormItem>
                    )}
                  />
                ) : null}
              </div>
            </DialogPanel>
            <DialogFooter>
              <DialogClose
                render={
                  <Button type="button" variant="outline" disabled={saving} />
                }
              >
                {t("common:actions.cancel")}
              </DialogClose>
              <Button type="submit" loading={saving}>
                {t("settings:adminNotebookModel.fields.save")}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogPopup>
    </Dialog>
  );
}
