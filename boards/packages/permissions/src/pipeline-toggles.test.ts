import { describe, expect, it } from "vite-plus/test";
import {
  defaultPipelineSettings,
  defaultWipSettings,
  isPipelineEnabled,
  normalizePipelineSettings,
  normalizeWipSettings,
  PIPELINE_TOGGLE_NAMES,
  WIP_DEFAULT_LIMIT,
  WIP_LIMIT_MAX,
} from "./pipeline-toggles";

describe("pipeline toggles", () => {
  it("defaults every toggle on except the paid judge and the nightly auto-merge", () => {
    const settings = defaultPipelineSettings();
    expect(settings.automation).toBe(true);
    const off = PIPELINE_TOGGLE_NAMES.filter((n) => !settings.toggles[n]);
    expect(off).toEqual(["abJudgeClaude", "evolveAutoMerge"]);
  });

  it("keeps known stored values, drops unknown keys and fills missing ones", () => {
    const settings = normalizePipelineSettings({
      automation: true,
      toggles: { swarm: false, removedToggle: false, cardAutofill: "no" },
    });
    expect(settings.toggles.swarm).toBe(false);
    expect(settings.toggles.cardAutofill).toBe(true);
    expect("removedToggle" in settings.toggles).toBe(false);
  });

  it("the master switch turns everything off without losing values", () => {
    const settings = normalizePipelineSettings({
      automation: false,
      toggles: { swarm: true },
    });
    expect(isPipelineEnabled(settings, "swarm")).toBe(false);
    expect(settings.toggles.swarm).toBe(true);
    expect(normalizePipelineSettings(null)).toEqual(defaultPipelineSettings());
  });
});

describe("WIP settings", () => {
  it("defaults to the normal mode with the shared limit", () => {
    expect(defaultWipSettings()).toEqual({
      limit: WIP_DEFAULT_LIMIT,
      mode: "normal",
    });
    expect(normalizeWipSettings(undefined)).toEqual(defaultWipSettings());
    expect(normalizeWipSettings("strict")).toEqual(defaultWipSettings());
    expect(normalizeWipSettings([])).toEqual(defaultWipSettings());
  });

  it("keeps an in-range integer limit and the strict mode", () => {
    expect(normalizeWipSettings({ limit: 1, mode: "strict" })).toEqual({
      limit: 1,
      mode: "strict",
    });
    expect(
      normalizeWipSettings({ limit: WIP_LIMIT_MAX, mode: "normal" }),
    ).toEqual({ limit: WIP_LIMIT_MAX, mode: "normal" });
  });

  it("falls back per field for an invalid limit or mode", () => {
    for (const limit of [0, -1, WIP_LIMIT_MAX + 1, 2.5, "10", null]) {
      expect(normalizeWipSettings({ limit, mode: "strict" })).toEqual({
        limit: WIP_DEFAULT_LIMIT,
        mode: "strict",
      });
    }
    expect(normalizeWipSettings({ limit: 3, mode: "loose" })).toEqual({
      limit: 3,
      mode: "normal",
    });
  });

  it("is read through the pipeline settings and kept when omitted", () => {
    const settings = normalizePipelineSettings({
      wip: { limit: 2, mode: "strict" },
    });
    expect(settings.wip).toEqual({ limit: 2, mode: "strict" });
    expect(normalizePipelineSettings({}).wip).toEqual(defaultWipSettings());
  });
});
