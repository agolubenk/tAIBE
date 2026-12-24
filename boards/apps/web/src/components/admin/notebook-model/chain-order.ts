import type { ModelPointPatch } from "@/fetchers/admin/update-notebook-model";
import type { ChainPoint } from "./chain-point-values";

export const CHAIN_POINTS_MAX = 4;

// The API takes the whole chain. A stored point goes back with its id and no
// key, so it keeps the key it has.
export function toChainPatch(chain: ChainPoint[]): ModelPointPatch[] {
  return chain.map(({ id, baseUrl, model, models }) => ({
    id,
    baseUrl,
    model,
    models,
  }));
}

export function movePoint(
  chain: ChainPoint[],
  index: number,
  step: -1 | 1,
): ChainPoint[] {
  const target = index + step;
  const point = chain[index];
  const other = chain[target];
  if (!point || !other) return chain;
  const next = [...chain];
  next[index] = other;
  next[target] = point;
  return next;
}

// The API counts calls by model name, for the first point that lists it. The
// index of that point when it stands before this one, else null.
export function countedAtIndex(
  points: { model: string | null; models: string[] }[],
  index: number,
): number | null {
  const name = points[index]?.model;
  if (!name) return null;
  const first = points.findIndex(
    (point) => point.model === name || point.models.includes(name),
  );
  return first < index ? first : null;
}
