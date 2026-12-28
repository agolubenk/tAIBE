import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { growth, MAX_GROWTH, SCALE } from "../fixtures/linear-time.js";

// TB-205: the time tests of redact and restore pass only if the growth check
// tells linear work from quadratic work. These two jobs have a known growth.
function numbers(n: number): Int32Array {
  const items = new Int32Array(n);
  for (let i = 0; i < n; i += 1) items[i] = i % 7;
  return items;
}

function sumAll(items: Int32Array): number {
  let total = 0;
  for (const item of items) total += item;
  return total;
}

function sumPairs(items: Int32Array): number {
  let total = 0;
  for (const a of items) for (const b of items) total += a ^ b;
  return total;
}

// TB-237: a CPU clock that moves in steps of 4 ms, like Linux at 250 Hz. The
// work moves it by a known time; `phase` is where in a step the check starts.
const STEP_MICROS = 4_000;
function steppedGrowth(phase: number, micros: (n: number) => number): number {
  let used = phase;
  vi.spyOn(process, "threadCpuUsage").mockImplementation(() => ({
    user: Math.floor(used / STEP_MICROS) * STEP_MICROS,
    system: 0,
  }));
  return growth(
    (n) => n,
    (n) => {
      used += micros(n);
    },
    3_000,
  );
}
const phases = Array.from({ length: 40 }, (_, i) => i * 100);

describe("growth", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the limit between linear and quadratic growth", () => {
    expect(MAX_GROWTH).toBeGreaterThan(SCALE);
    expect(MAX_GROWTH).toBeLessThan(SCALE * SCALE);
  });

  it("passes linear work", () => {
    expect(growth(numbers, sumAll, 2_000_000)).toBeLessThan(MAX_GROWTH);
  });

  // TB-249: the time a run waits is not counted. Here the large run waits
  // 20 ms and the small one 1 ms, with no work: a wall clock sees growth 20.
  it("does not count the time a run waits for the CPU", () => {
    const cell = new Int32Array(new SharedArrayBuffer(4));
    const wait = (ms: number) => Atomics.wait(cell, 0, 0, ms);
    expect(
      growth(
        (n) => n,
        (n) => wait(n === 1_000 ? 20 : 1),
        1_000,
      ),
    ).toBeLessThan(MAX_GROWTH);
  });

  // The small run takes 0.75 ms and the large one 3 ms, both below one step.
  it("passes linear work on a clock with steps longer than a run", () => {
    const seen = phases.map((phase) => steppedGrowth(phase, (n) => n));
    expect(Math.max(...seen)).toBeLessThan(MAX_GROWTH);
  });

  // The small run takes 0.75 ms and the large one 12 ms.
  it("catches quadratic work on a clock with steps longer than a run", () => {
    const seen = phases.map((phase) =>
      steppedGrowth(phase, (n) => (n * n) / 750),
    );
    expect(Math.min(...seen)).toBeGreaterThan(MAX_GROWTH);
  });

  // A pause in a small run makes the growth smaller, so this case takes the
  // largest of three checks.
  it("catches quadratic work", () => {
    const checks = [1, 2, 3].map(() => growth(numbers, sumPairs, 2_000));
    expect(Math.max(...checks)).toBeGreaterThan(MAX_GROWTH);
  });
});
