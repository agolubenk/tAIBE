import type { TFunction } from "i18next";
import { z } from "zod";
import type { NotebookModelSettings } from "@/fetchers/admin/get-notebook-model";
import type { ModelPointPatch } from "@/fetchers/admin/update-notebook-model";
import { isHttpsUrl, isOpenRouter, urlOrigin } from "./api-address";
import {
  areFallbackModelsValid,
  FALLBACK_MODELS_MAX,
  MODEL_NAME_MAX,
  parseFallbackModels,
} from "./fallback-models";

export type ChainPoint = NotebookModelSettings["chain"][number];

export type ChainPointValues = {
  baseUrl: string;
  model: string;
  models: string;
  key: string;
  removeKey: boolean;
};

export function toChainPointValues(point: ChainPoint | null): ChainPointValues {
  return {
    baseUrl: point?.baseUrl ?? "",
    model: point?.model ?? "",
    models: point?.models.join(", ") ?? "",
    key: "",
    removeKey: false,
  };
}

export function hasStoredKey(point: ChainPoint | null) {
  return point?.keySource === "settings" || point?.keyUnreadable === true;
}

export function createChainPointSchema(t: TFunction, point: ChainPoint | null) {
  return z
    .object({
      baseUrl: z
        .string()
        .trim()
        .max(500)
        .refine(isHttpsUrl, {
          message: t("settings:adminNotebookModel.validation.baseUrl"),
        }),
      model: z
        .string()
        .trim()
        .min(1, t("settings:adminNotebookModel.validation.model"))
        .max(MODEL_NAME_MAX),
      models: z.string(),
      key: z.string().trim().max(500),
      removeKey: z.boolean(),
    })
    .refine(
      ({ baseUrl, models }) =>
        !isOpenRouter(baseUrl) || areFallbackModelsValid(models),
      {
        path: ["models"],
        message: t("settings:adminNotebookModel.validation.models", {
          max: FALLBACK_MODELS_MAX,
        }),
      },
    )
    .refine(
      // The API refuses to move a stored key to another host.
      ({ baseUrl, key, removeKey }) =>
        !point ||
        !hasStoredKey(point) ||
        removeKey ||
        key !== "" ||
        urlOrigin(baseUrl) === urlOrigin(point.baseUrl),
      {
        path: ["key"],
        message: t("settings:adminNotebookModel.validation.keyForNewAddress"),
      },
    );
}

// A key left out stays as it is on the server; null removes it.
export function toPointPatch(
  values: ChainPointValues,
  point: ChainPoint | null,
): ModelPointPatch {
  const key = values.removeKey ? null : values.key.trim() || undefined;
  return {
    ...(point ? { id: point.id } : {}),
    baseUrl: values.baseUrl.trim(),
    model: values.model.trim(),
    models: isOpenRouter(values.baseUrl)
      ? parseFallbackModels(values.models)
      : [],
    ...(key === undefined ? {} : { key }),
  };
}
