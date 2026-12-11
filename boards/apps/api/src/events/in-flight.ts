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

export async function settleEventHandlers(): Promise<void> {
  // A handler can publish again, so wait until no new handler started.
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}
