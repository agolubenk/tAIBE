import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { formatDate, formatDateTime, formatRelativeTime } from "@/lib/format";
import { ForestTaskLink } from "../forest-task-link";
import type { ForestPermanentCard } from "../forest-types";
import { RelativeTime } from "../relative-time";
import { paramDate, paramNumber, paramText, runLink } from "./permanent-params";

// The API counts green runs up to this number and the tab shows «100+».
const GREEN_STREAK_MAX = 100;

const URGENCY_VARIANT = {
  red: "error",
  overdue: "warning",
  review: "warning",
} as const;

// A review date is a calendar day ("2027-03-01"): shown as is, in UTC, so a
// browser west of Greenwich does not show the day before.
const day = (value: string) =>
  formatDate(value, { dateStyle: "medium", timeZone: "UTC" });

function Detail({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground text-xs">{children}</p>;
}

// What the lane of a category shows (spec r100, owner row): a check — the
// newest run and the green streak; a periodic — the next due date; a focus —
// its state, goal and episode date; an accepted — reason, boundary, review.
function LaneDetails({ card }: { card: ForestPermanentCard }) {
  const { t } = useTranslation();
  const params = card.permanenceParams;
  const key = "workspace:forest.permanent";

  if (card.permanence === "check") {
    const ref = paramText(params, "guard", "ref");
    const href = card.lastRun ? runLink(card.lastRun.runUrl) : undefined;
    return (
      <>
        {card.lastRun ? (
          <Detail>
            {/* Only an http(s) run is a link: a "javascript:" one stays text. */}
            {href ? (
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                className="underline-offset-2 hover:underline"
              >
                <RelativeTime value={card.lastRun.ranAt} nested>
                  {t(`${key}.run.${card.lastRun.status}`, {
                    when: formatRelativeTime(card.lastRun.ranAt),
                  })}
                </RelativeTime>
              </a>
            ) : (
              <RelativeTime value={card.lastRun.ranAt}>
                {t(`${key}.run.${card.lastRun.status}`, {
                  when: formatRelativeTime(card.lastRun.ranAt),
                })}
              </RelativeTime>
            )}
          </Detail>
        ) : (
          <Detail>{t(`${key}.run.none`)}</Detail>
        )}
        {card.greenStreak ? (
          <Detail>
            {card.greenStreak >= GREEN_STREAK_MAX
              ? t(`${key}.streakMax`, { count: GREEN_STREAK_MAX })
              : t(`${key}.streak`, { count: card.greenStreak })}
          </Detail>
        ) : null}
        {ref ? <Detail>{t(`${key}.guard`, { ref })}</Detail> : null}
      </>
    );
  }
  if (card.permanence === "periodic") {
    const days = paramNumber(params, "interval", "days");
    const cron = paramText(params, "interval", "cron");
    return (
      <>
        <Detail>
          {card.nextDueAt
            ? t(`${key}.nextDue`, { when: formatDateTime(card.nextDueAt) })
            : t(`${key}.nextDueNone`)}
        </Detail>
        {days !== undefined ? (
          <Detail>{t(`${key}.everyDays`, { count: days })}</Detail>
        ) : cron ? (
          <Detail>{t(`${key}.cron`, { cron })}</Detail>
        ) : null}
      </>
    );
  }
  if (card.permanence === "focus") {
    const goal = paramText(params, "goal");
    const dueAt = paramText(params, "dueAt");
    const state = paramText(params, "state") === "focus" ? "focus" : "dormant";
    return (
      <>
        <Detail>{t(`${key}.focusState.${state}`)}</Detail>
        {goal ? <Detail>{t(`${key}.goal`, { goal })}</Detail> : null}
        {dueAt ? (
          <Detail>
            {t(`${key}.episodeDue`, {
              when: paramDate(dueAt, formatDateTime),
            })}
          </Detail>
        ) : null}
      </>
    );
  }
  const reason = paramText(params, "reason");
  const boundary = paramText(params, "boundary");
  const reviewAt = paramText(params, "reviewAt");
  return (
    <>
      {reason ? (
        <Detail>
          <span className="line-clamp-3">{t(`${key}.reason`, { reason })}</span>
        </Detail>
      ) : null}
      {boundary ? (
        <Detail>
          <span className="line-clamp-2">
            {t(`${key}.boundary`, { boundary })}
          </span>
        </Detail>
      ) : null}
      {reviewAt ? (
        <Detail>
          {t(`${key}.reviewAt`, { when: paramDate(reviewAt, day) })}
        </Detail>
      ) : null}
    </>
  );
}

export function PermanentCard({
  workspaceId,
  card,
}: {
  workspaceId: string;
  card: ForestPermanentCard;
}) {
  const { t } = useTranslation();
  return (
    <li className="flex flex-col gap-1 rounded-lg border bg-card px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <ForestTaskLink
          workspaceId={workspaceId}
          projectId={card.projectId}
          taskId={card.taskId}
          number={card.number}
          title={card.title}
        />
        {card.urgency ? (
          <Badge variant={URGENCY_VARIANT[card.urgency]}>
            {t(`workspace:forest.permanent.urgency.${card.urgency}`)}
          </Badge>
        ) : null}
        <Badge variant="outline" className="ms-auto">
          {card.projectName}
        </Badge>
      </div>
      <LaneDetails card={card} />
    </li>
  );
}
