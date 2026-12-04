import type { Episode } from "./episodes";
import { type ClosedBug, SUMMARY_BUG_LIMIT } from "./linked-bugs";

// The summary of an episode is written once: the entry marks the episode, so
// a rollback that returns the state «focus» (TB-43) does not repeat it.
export const FOCUS_END_ACTION = "permanence.focus_end";
// The comment has no user row: the server writes it (Д1), like a synced
// comment of an integration.
export const SUMMARY_SOURCE = "permanence";
const TITLE_LIMIT = 120;

const day = (date: Date) => date.toISOString().slice(0, 10);

// Mechanical, no model on the server (R-071): the episode, the close date,
// the closed bugs.
export function focusSummary(episode: Episode, bugs: ClosedBug[]) {
  const lines = [
    `Итог фокус-эпизода «${episode.title}»: закрыт ${episode.completedAt ? day(episode.completedAt) : "—"}.`,
  ];
  if (bugs.length === 0) {
    lines.push("Закрытых ошибок нет.");
    return lines.join("\n");
  }
  const shown = bugs.slice(0, SUMMARY_BUG_LIMIT);
  lines.push(
    bugs.length > SUMMARY_BUG_LIMIT
      ? `Закрытые ошибки (первые ${SUMMARY_BUG_LIMIT}):`
      : `Закрытые ошибки: ${bugs.length}.`,
  );
  for (const bug of shown) {
    // By code points: a cut by UTF-16 units can split an emoji in two.
    const points = Array.from(bug.title);
    const title =
      points.length > TITLE_LIMIT
        ? `${points.slice(0, TITLE_LIMIT - 1).join("")}…`
        : bug.title;
    lines.push(`- ${bug.number === null ? "" : `#${bug.number} `}${title}`);
  }
  if (bugs.length > SUMMARY_BUG_LIMIT) lines.push("- и другие");
  return lines.join("\n");
}
