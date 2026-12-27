import type { TFunction } from "i18next";
import { z } from "zod";
import { isHttpsUrl, isOpenRouter } from "./api-address";
import { areFallbackModelsValid, FALLBACK_MODELS_MAX } from "./fallback-models";

const DAILY_MAX_LIMIT = 100_000;

export function createModelFormSchema(t: TFunction) {
  return z
    .object({
      baseUrl: z
        .string()
        .trim()
        .max(500)
        .refine((value) => value === "" || isHttpsUrl(value), {
          message: t("settings:adminNotebookModel.validation.baseUrl"),
        }),
      model: z.string().trim().max(200),
      models: z.string(),
      embedModel: z.string().trim().max(200),
      dailyMax: z
        .string()
        .trim()
        .refine(
          (value) =>
            value === "" ||
            (/^\d+$/.test(value) && Number(value) <= DAILY_MAX_LIMIT),
          {
            message: t("settings:adminNotebookModel.validation.dailyMax", {
              max: DAILY_MAX_LIMIT,
            }),
          },
        ),
    })
    .refine(
      // The field is on screen only for an OpenRouter address.
      ({ baseUrl, models }) =>
        !isOpenRouter(baseUrl) || areFallbackModelsValid(models),
      {
        path: ["models"],
        message: t("settings:adminNotebookModel.validation.models", {
          max: FALLBACK_MODELS_MAX,
        }),
      },
    );
}
