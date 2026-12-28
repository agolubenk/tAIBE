import type { NotebookModelSettings } from "@/fetchers/admin/get-notebook-model";
import type { NotebookModelPatch } from "@/fetchers/admin/update-notebook-model";
import { isOpenRouter } from "./api-address";
import { parseFallbackModels } from "./fallback-models";

export type ModelFormValues = {
  baseUrl: string;
  model: string;
  models: string;
  embedModel: string;
  dailyMax: string;
};

const TEXT_FIELDS = ["baseUrl", "model", "embedModel"] as const;

export function toModelFormValues(
  settings: Pick<
    NotebookModelSettings,
    "baseUrl" | "model" | "models" | "embedModel" | "dailyMax"
  >,
): ModelFormValues {
  return {
    baseUrl: settings.baseUrl,
    model: settings.model ?? "",
    models: settings.models.join(", "),
    embedModel: settings.embedModel,
    dailyMax: String(settings.dailyMax),
  };
}

// Only the fields the admin changed are sent, so a value that still comes
// from the server's environment stays there. An emptied field goes back to
// the server's default.
export function toModelPatch(
  values: ModelFormValues,
  current: ModelFormValues,
): NotebookModelPatch {
  const patch: NotebookModelPatch = {};
  for (const field of TEXT_FIELDS) {
    const value = values[field].trim();
    if (value === current[field].trim()) continue;
    patch[field] = value === "" ? null : value;
  }
  // Hidden for another address: the saved list waits there unchanged.
  const models = parseFallbackModels(values.models);
  if (
    isOpenRouter(values.baseUrl) &&
    models.join() !== parseFallbackModels(current.models).join()
  ) {
    patch.models = models;
  }
  const dailyMax = values.dailyMax.trim();
  if (dailyMax !== current.dailyMax.trim()) {
    patch.dailyMax = dailyMax === "" ? null : Number(dailyMax);
  }
  return patch;
}
