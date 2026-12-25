import { describe, expect, it } from "vite-plus/test";
import { toModelFormValues, toModelPatch } from "./model-form-values";

const current = toModelFormValues({
  baseUrl: "https://openrouter.ai/api/v1",
  model: null,
  models: ["a/one"],
  embedModel: "qwen3-embedding:0.6b",
  dailyMax: 500,
});

describe("toModelPatch", () => {
  it("sends nothing when nothing changed", () => {
    expect(toModelPatch({ ...current }, current)).toEqual({});
  });

  it("sends only the changed fields, trimmed", () => {
    expect(
      toModelPatch(
        { ...current, model: "  openai/gpt-4o-mini ", dailyMax: "200" },
        current,
      ),
    ).toEqual({ model: "openai/gpt-4o-mini", dailyMax: 200 });
  });

  it("sends the fallback models of an OpenRouter address as a list", () => {
    expect(
      toModelPatch({ ...current, models: "b/two, a/one,, b/two" }, current),
    ).toEqual({ models: ["b/two", "a/one"] });
    expect(toModelPatch({ ...current, models: " " }, current)).toEqual({
      models: [],
    });
  });

  it("leaves the fallback models alone for another address", () => {
    expect(
      toModelPatch(
        { ...current, baseUrl: "https://gw.example/v1", models: "" },
        current,
      ),
    ).toEqual({ baseUrl: "https://gw.example/v1" });
  });

  it("clears an emptied field back to the server default", () => {
    expect(
      toModelPatch({ ...current, embedModel: " ", dailyMax: "" }, current),
    ).toEqual({ embedModel: null, dailyMax: null });
  });
});
