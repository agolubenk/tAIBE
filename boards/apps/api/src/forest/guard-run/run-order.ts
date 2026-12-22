// TB-45 rule 7: runs are ordered by (runCreatedAt, attempt), then runId.
// A rerun of the last run has the same runCreatedAt and a greater attempt.
export type RunKey = { runCreatedAt: Date; attempt: number; runId: number };

export function compareRunKeys(a: RunKey, b: RunKey): number {
  const byCreated = a.runCreatedAt.getTime() - b.runCreatedAt.getTime();
  if (byCreated !== 0) return Math.sign(byCreated);
  if (a.attempt !== b.attempt) return Math.sign(a.attempt - b.attempt);
  return Math.sign(a.runId - b.runId);
}

export type RunDecision =
  // An older run, or a green one: a history row only.
  | { bug: "none"; applies: boolean }
  // A newer red with an open bug from the last red: a comment into it.
  | { bug: "comment"; applies: true; bugTaskId: string }
  // A newer red without one: a new child bug.
  | { bug: "create"; applies: true };

// What a new run changes. Only a run newer than the last recorded one moves
// the card's result, streak and bug; an equal key is not newer.
export function decideRun(input: {
  status: "green" | "red";
  key: RunKey;
  last: RunKey | null;
  openBugId: string | null;
}): RunDecision {
  const applies =
    input.last === null || compareRunKeys(input.key, input.last) > 0;
  if (!applies || input.status === "green") return { bug: "none", applies };
  if (input.openBugId) {
    return { bug: "comment", applies: true, bugTaskId: input.openBugId };
  }
  return { bug: "create", applies: true };
}

// Client clocks: a time past now + 5 min would make every later run «older»
// and freeze the card.
export const FUTURE_SLACK_MS = 5 * 60_000;

export function isFromFuture(times: Date[], now: Date): boolean {
  return times.some((time) => time.getTime() > now.getTime() + FUTURE_SLACK_MS);
}
