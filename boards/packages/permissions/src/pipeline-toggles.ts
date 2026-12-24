// Automated parts of the team process a product (workspace) can switch off in
// its settings. Each key is enforced where the automation runs: the API for
// card fill, the layer's hooks and tools (`.claude/scripts/pipeline_settings.py`
// reads the same keys — its test checks they match this file). A key that is
// not enforced somewhere must not be listed here.
export const pipelineToggles = {
  // Evolution of the process (eval/evolve, docs: eval/evolve/README.md)
  abJudge: { group: "evolution", default: true },
  // Claude as a judge spends the owner's tokens: off until the owner turns it on.
  abJudgeClaude: { group: "evolution", default: false },
  askOnce: { group: "evolution", default: true },
  handoffDupes: { group: "evolution", default: true },
  // The nightly run merging its own PRs: closed until the owner turns it on.
  evolveAutoMerge: { group: "evolution", default: false },
  // Automatic parts of the pipeline
  promptBrief: { group: "pipeline", default: true },
  successorAuto: { group: "pipeline", default: true },
  grillHint: { group: "pipeline", default: true },
  nerveWakes: { group: "pipeline", default: true },
  swarm: { group: "pipeline", default: true },
  councilReview: { group: "pipeline", default: true },
  cardAutofill: { group: "pipeline", default: true },
} as const satisfies Record<
  string,
  { group: "evolution" | "pipeline"; default: boolean }
>;

export type PipelineToggle = keyof typeof pipelineToggles;

export const PIPELINE_TOGGLE_NAMES = Object.keys(
  pipelineToggles,
) as PipelineToggle[];

// WIP limit of the product (TB-268): at most N cards «в работе» at once.
// normal — the workspace's own limit (5 by default), strict — one card until
// the resources and the quota recover.
export type WipMode = "normal" | "strict";
export type WipSettings = { limit: number; mode: WipMode };

export const WIP_DEFAULT_LIMIT = 5;
export const WIP_LIMIT_MAX = 50;

export function defaultWipSettings(): WipSettings {
  return { limit: WIP_DEFAULT_LIMIT, mode: "normal" };
}

export function normalizeWipSettings(value: unknown): WipSettings {
  const settings = defaultWipSettings();
  if (!value || typeof value !== "object") return settings;
  const raw = value as { limit?: unknown; mode?: unknown };
  if (
    typeof raw.limit === "number" &&
    Number.isInteger(raw.limit) &&
    raw.limit >= 1 &&
    raw.limit <= WIP_LIMIT_MAX
  ) {
    settings.limit = raw.limit;
  }
  if (raw.mode === "normal" || raw.mode === "strict") settings.mode = raw.mode;
  return settings;
}

export type PipelineSettings = {
  // Master switch: off turns every toggle off without losing their values.
  automation: boolean;
  toggles: Record<PipelineToggle, boolean>;
  wip: WipSettings;
};

export function defaultPipelineSettings(): PipelineSettings {
  const toggles = {} as Record<PipelineToggle, boolean>;
  for (const name of PIPELINE_TOGGLE_NAMES) {
    toggles[name] = pipelineToggles[name].default;
  }
  return { automation: true, toggles, wip: defaultWipSettings() };
}

// Stored settings may predate a toggle or carry a removed one: unknown keys are
// dropped, missing ones take their default.
export function normalizePipelineSettings(value: unknown): PipelineSettings {
  const settings = defaultPipelineSettings();
  if (!value || typeof value !== "object") return settings;
  const raw = value as { automation?: unknown; toggles?: unknown };
  if (typeof raw.automation === "boolean") settings.automation = raw.automation;
  if (raw.toggles && typeof raw.toggles === "object") {
    for (const name of PIPELINE_TOGGLE_NAMES) {
      const v = (raw.toggles as Record<string, unknown>)[name];
      if (typeof v === "boolean") settings.toggles[name] = v;
    }
  }
  settings.wip = normalizeWipSettings((raw as { wip?: unknown }).wip);
  return settings;
}

export function isPipelineEnabled(
  settings: PipelineSettings,
  name: PipelineToggle,
): boolean {
  return settings.automation && settings.toggles[name];
}
