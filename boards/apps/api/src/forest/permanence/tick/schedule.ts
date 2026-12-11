import { Cron } from "croner";

// The interval of a periodic question (permanence-params.ts, scheduleSchema):
// a number of days or a cron expression in UTC, at most once a day.
export type Schedule = { days: number } | { cron: string };

const DAY_MS = 86_400_000;

// The first point of the schedule strictly after `after`.
export function nextPoint(schedule: Schedule, after: Date): Date {
  if ("days" in schedule) {
    return new Date(after.getTime() + schedule.days * DAY_MS);
  }
  const next = new Cron(schedule.cron, {
    paused: true,
    timezone: "UTC",
  }).nextRun(after);
  // The params schema accepts only a cron with future runs.
  if (!next) throw new Error(`cron "${schedule.cron}" has no next run`);
  return next;
}

// Count «plan» (rule 6): the next point after the last due date. A server
// that slept, or an episode that stayed open over several points, skips to
// the first point after now in the same phase — one episode, not a backlog
// of overdue ones that open one after another.
export function nextPlanDue(schedule: Schedule, lastDue: Date, now: Date) {
  if ("days" in schedule) {
    const step = schedule.days * DAY_MS;
    const passed = Math.max(0, now.getTime() - lastDue.getTime());
    const steps = Math.floor(passed / step) + 1;
    return new Date(lastDue.getTime() + steps * step);
  }
  return nextPoint(schedule, lastDue > now ? lastDue : now);
}
