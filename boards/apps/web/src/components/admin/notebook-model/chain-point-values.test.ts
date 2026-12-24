import type { TFunction } from "i18next";
import { describe, expect, it } from "vite-plus/test";
import {
  type ChainPoint,
  type ChainPointValues,
  createChainPointSchema,
  toChainPointValues,
  toPointPatch,
} from "./chain-point-values";

const stored = {
  id: "p1",
  baseUrl: "https://openrouter.ai/api/v1",
  model: "a/one",
  models: ["b/two"],
  keySource: "settings",
  keyUnreadable: false,
} as ChainPoint;
const t = ((key: string) => key) as unknown as TFunction;

function errors(
  changes: Partial<ChainPointValues>,
  point: ChainPoint | null = stored,
) {
  const values = { ...toChainPointValues(point), ...changes };
  const result = createChainPointSchema(t, point).safeParse(values);
  return result.success ? [] : result.error.issues.map(({ path }) => path[0]);
}

describe("chain point form", () => {
  it("asks for an https address and a model", () => {
    expect(errors({}, null)).toEqual(["baseUrl", "model"]);
    expect(errors({ baseUrl: "http://gw.example" }, null)).toContain("baseUrl");
  });

  it("asks for the key again only when the host of a stored key changes", () => {
    const moved = { baseUrl: "https://gw.example/v1" };
    expect(errors({ baseUrl: "https://openrouter.ai/api/v2" })).toEqual([]);
    expect(errors(moved)).toEqual(["key"]);
    expect(errors({ ...moved, key: "sk-new" })).toEqual([]);
    expect(errors({ ...moved, removeKey: true })).toEqual([]);
    expect(errors(moved, { ...stored, keySource: "file" })).toEqual([]);
    expect(
      errors(moved, { ...stored, keySource: null, keyUnreadable: true }),
    ).toEqual(["key"]);
  });

  it("limits the fallback models while their field is on screen", () => {
    const models = "a, b, c, d";
    expect(errors({ models })).toEqual(["models"]);
    expect(
      errors({ models, baseUrl: "https://gw.example/v1", key: "sk-new" }),
    ).toEqual([]);
  });

  it("leaves the key out to keep it and sends null to remove it", () => {
    const values = toChainPointValues(stored);
    expect(toPointPatch(values, stored)).toEqual({
      id: "p1",
      baseUrl: stored.baseUrl,
      model: "a/one",
      models: ["b/two"],
    });
    expect(toPointPatch({ ...values, key: " sk-new " }, stored).key).toBe(
      "sk-new",
    );
    expect(
      toPointPatch({ ...values, key: "sk-new", removeKey: true }, stored).key,
    ).toBeNull();
  });

  it("sends a new point without an id, and no fallbacks to another address", () => {
    expect(
      toPointPatch(
        {
          baseUrl: " https://gw.example/v1 ",
          model: " m ",
          models: "x",
          key: "",
          removeKey: false,
        },
        null,
      ),
    ).toEqual({ baseUrl: "https://gw.example/v1", model: "m", models: [] });
  });
});
