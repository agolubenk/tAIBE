import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { formatDate, formatRelativeTime } from "@/lib/format";
import type { ForestFire } from "./forest-types";
import { ForestTaskLink } from "./forest-task-link";
import { RelativeTime } from "./relative-time";

// TB-45 rule 8 (S45-5b): the two reasons a permanent card burns in «Пульс».
// The fields are additive: an item without `reason` reads as before.

type FireRoot = NonNullable<ForestFire["root"]>;

// A review date is a calendar day sent as midnight UTC: west of Greenwich
// the local day would be the day before.
const REVIEW_DAY: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
};

function RootRef({
  workspaceId,
  root,
}: {
  workspaceId: string;
  root: FireRoot;
}) {
  const { t } = useTranslation();
  // The root's own project: a person can move the episode to another one.
  return (
    <span className="flex min-w-0 items-center gap-1 text-muted-foreground text-xs">
      {t("workspace:forest.pulse.root")}
      <ForestTaskLink
        workspaceId={workspaceId}
        projectId={root.projectId}
        taskId={root.taskId}
        number={root.number}
        title={root.title}
      />
    </span>
  );
}

export function FireReason({
  workspaceId,
  fire,
}: {
  workspaceId: string;
  fire: ForestFire;
}) {
  const { t } = useTranslation();
  if (fire.reason === "episode_overdue") {
    return (
      <>
        <Badge variant="warning">
          {t("workspace:forest.pulse.reason.episodeOverdue")}
        </Badge>
        {fire.root && fire.root.taskId !== fire.taskId ? (
          <RootRef workspaceId={workspaceId} root={fire.root} />
        ) : null}
      </>
    );
  }
  if (fire.reason === "review_due") {
    return (
      <Badge variant="info">
        {t("workspace:forest.pulse.reason.reviewDue")}
      </Badge>
    );
  }
  return null;
}

// The time next to the item: the date the reason counts from, else the age.
export function FireWhen({ fire }: { fire: ForestFire }) {
  const { t } = useTranslation();
  const className = "ms-auto text-muted-foreground text-xs";
  if (fire.reason === "episode_overdue" && fire.dueAt) {
    return (
      <RelativeTime value={fire.dueAt} className={className}>
        {t("workspace:forest.pulse.overdue", {
          when: formatRelativeTime(fire.dueAt),
        })}
      </RelativeTime>
    );
  }
  if (fire.reason === "review_due" && fire.dueAt) {
    return (
      <span className={className}>
        {t("workspace:forest.pulse.reviewFrom", {
          date: formatDate(fire.dueAt, REVIEW_DAY),
        })}
      </span>
    );
  }
  return (
    <RelativeTime value={fire.createdAt} className={className}>
      {t("workspace:forest.pulse.since", {
        when: formatRelativeTime(fire.createdAt),
      })}
    </RelativeTime>
  );
}
