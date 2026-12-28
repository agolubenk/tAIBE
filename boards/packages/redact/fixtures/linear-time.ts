// TB-205, TB-209: a time check that holds on a slow or busy CI runner. The
// work runs at n and at n / SCALE, back to back, so both runs see the same
// runner: linear work grows SCALE times, quadratic work SCALE² times. An
// absolute limit in milliseconds failed on the shared runner, which was 10 to
// 17 times slower than a Mac (redact 256 000 characters: 6 ms on a Mac, up to
// 330 ms on the runner; restore 7000 blocks: 65 ms and up to 1112 ms), on
// PRs that did not change the code it timed.
//
// TB-249: the clock is CPU time, not wall time. On a busy machine the system
// takes the CPU away for whole time slices: a short run at n / SCALE often ends
// inside one slice, a run SCALE times longer does not, so wall time grew 0.2 to
// 17.6 times for linear work (30 busy processes on 15 cores, 100 checks, 8 over
// MAX_GROWTH). CPU time does not count the time the work waited for the CPU:
// 3.6 to 4.5 times on the same machine, 0 over.
//
// TB-237: Linux moves the CPU time of a running thread only at a timer tick
// (steps of 1 ms in Docker on a Mac; 4 ms with a 250 Hz kernel), macOS moves it
// all the time. A run shorter than a tick read as 0: CI saw growth 59.98 for
// linear work, 3 ms against the 0.05 ms floor. So each size runs again until
// it has used MIN_TOTAL_MS, many ticks, and counts the mean of these runs.
export const SCALE = 4;
// Between the linear SCALE and the quadratic SCALE².
export const MAX_GROWTH = 10;
const ROUNDS = 3;
const MIN_TOTAL_MS = 20;
// Work that waits uses almost no CPU time and would never reach MIN_TOTAL_MS:
// the repeats stop after this much wall time.
const MAX_WALL_MS = 1_000;
// All runs of one size together count as at least this long, never 0.
const MIN_MS = 0.05;

// CPU time of this thread in microseconds (CI Node 24 and the Mac Node 22.23
// have threadCpuUsage). An older Node has only the process clock, which also
// counts the GC and compiler threads.
function cpuMicros(): number {
  const used =
    typeof process.threadCpuUsage === "function"
      ? process.threadCpuUsage()
      : process.cpuUsage();
  return used.user + used.system;
}

// Mean CPU time of one run, in milliseconds.
function timed(run: () => unknown): number {
  const deadline = performance.now() + MAX_WALL_MS;
  const started = cpuMicros();
  let runs = 0;
  let total = 0;
  do {
    run();
    runs += 1;
    total = (cpuMicros() - started) / 1000;
  } while (total < MIN_TOTAL_MS && performance.now() < deadline);
  return Math.max(total, MIN_MS) / runs;
}

// How many times the work grows from n / SCALE to n. Each size counts its
// fastest round: a pause of the runner only makes a round slower, so the check
// takes up to ROUNDS rounds before it reports a growth. The inputs are built
// before the clock starts, and the first run, with cold code, is not counted.
export function growth<T>(
  make: (n: number) => T,
  work: (input: T) => unknown,
  n: number,
): number {
  const small = make(Math.floor(n / SCALE));
  const large = make(n);
  work(small);
  let fastSmall = Number.POSITIVE_INFINITY;
  let fastLarge = Number.POSITIVE_INFINITY;
  for (let round = 0; round < ROUNDS; round += 1) {
    fastSmall = Math.min(
      fastSmall,
      timed(() => work(small)),
    );
    fastLarge = Math.min(
      fastLarge,
      timed(() => work(large)),
    );
    if (fastLarge / fastSmall < MAX_GROWTH) break;
  }
  return fastLarge / fastSmall;
}
