// Handlers outlive the producer: emit() does not wait for them. A test that
// truncates the database while one still holds a table lock deadlocks (40P01).
// Own module: integration tests mock "./index", and a mock without this
// export would break every test that resets the database (#620).
const inFlight = new Set<Promise<void>>();

export function trackHandler(run: Promise<void>): Promise<void> {
  inFlight.add(run);
  void run.finally(() => inFlight.delete(run));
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

export async function settleEventHandlers(): Promise<void> {
  // A handler can publish again, so wait until no new handler started.
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}
