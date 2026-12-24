// Handlers outlive the producer: emit() does not wait for them. A test that
// truncates the database while one still holds a table lock deadlocks (40P01).
// Own module: integration tests mock "./index", and a mock without this
// export would break every test that resets the database (#620).
const inFlight = new Map<Promise<void>, string>();

// How long a reset waits for handlers before it names them (TB-321). Under
// the integration hook timeout (60 s, vitest.integration.config.ts), so the
// error is ours and says which event is stuck.
export const SETTLE_TIMEOUT_MS = 45_000;

export function trackHandler(
  run: Promise<void>,
  eventType = "?",
): Promise<void> {
  inFlight.set(run, eventType);
  // A failing handler is logged where it runs; here it must not surface as an
  // unhandled rejection (TB-321).
  const drop = () => inFlight.delete(run);
  void run.then(drop, drop);
  return run;
}

/**
 * Work the request does not wait for: a sync to a provider, a seat count. An
 * error is logged, and settleEventHandlers() waits for the work, so a test
 * does not truncate the tables it still reads (TB-291).
 */
export function runInBackground(failure: string, work: Promise<unknown>): void {
  void trackHandler(
    work.then(
      () => {},
      (error: unknown) => console.error(failure, error),
    ),
  );
}

export async function settleEventHandlers(
  timeoutMs: number = SETTLE_TIMEOUT_MS,
): Promise<void> {
  // A handler can publish again, so wait until no new handler started.
  const deadline = Date.now() + timeoutMs;
  while (inFlight.size > 0) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), left);
    });
    const outcome = await Promise.race([
      Promise.allSettled([...inFlight.keys()]).then(() => "settled" as const),
      timeout,
    ]);
    clearTimeout(timer);
    if (outcome === "timeout") break;
  }
  if (inFlight.size === 0) return;
  const stuck = [...new Set(inFlight.values())].sort().join(", ");
  throw new Error(
    `settleEventHandlers: обработчик не завершился за ${Math.round(timeoutMs / 1000)} с (события: ${stuck}). Базу не сбрасываем: идёт гонка 40P01`,
  );
}
