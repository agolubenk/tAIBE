export const FALLBACK_MODELS_MAX = 3;
export const MODEL_NAME_MAX = 200;

// Typed as one line, "a/b, c/d"; the order is the order OpenRouter tries.
export function parseFallbackModels(value: string): string[] {
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  return [...new Set(names)];
}

export function areFallbackModelsValid(value: string) {
  const names = parseFallbackModels(value);
  return (
    names.length <= FALLBACK_MODELS_MAX &&
    names.every((name) => name.length <= MODEL_NAME_MAX)
  );
}
