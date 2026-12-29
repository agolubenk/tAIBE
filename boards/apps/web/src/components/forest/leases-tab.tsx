import { Bot, Hand, User } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import useRequestLeaseRelease from "@/hooks/mutations/forest/use-request-lease-release";
import useLeases from "@/hooks/queries/forest/use-leases";
import { formatRelativeTime } from "@/lib/format";
import { ForestListState } from "./forest-list-state";
import { ForestTaskLink } from "./forest-task-link";
import { RelativeTime } from "./relative-time";

export function LeasesTab({ workspaceId }: { workspaceId: string }) {
  const { t } = useTranslation();
  const leases = useLeases(workspaceId);
  const release = useRequestLeaseRelease(workspaceId);

  return (
    <div className="flex flex-col gap-3">
      <p className="max-w-2xl text-muted-foreground text-sm">
        {t("workspace:forest.hints.leases")}
      </p>
      <ForestListState
        isLoading={leases.isLoading}
        isError={leases.isError}
        onRetry={() => void leases.refetch()}
        isEmpty={!leases.data?.length}
        empty={t("workspace:forest.leases.empty")}
      >
        <ul className="flex flex-col gap-2">
          {leases.data?.map((lease) => (
            <li
              key={lease.taskId}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-card px-3 py-2"
            >
              <ForestTaskLink
                workspaceId={workspaceId}
                projectId={lease.projectId}
                taskId={lease.taskId}
                number={lease.number}
                title={lease.title}
                className="flex-1 font-medium text-sm"
              />
              <Badge variant="outline">{lease.projectName}</Badge>
              <span className="flex items-center gap-1.5 text-sm">
                {lease.holderKind === "agent" ? (
                  <Bot aria-hidden="true" className="size-3.5" />
                ) : (
                  <User aria-hidden="true" className="size-3.5" />
                )}
                {lease.holderName}
              </span>
              {lease.step ? (
                <span
                  className="min-w-0 max-w-full truncate text-muted-foreground text-xs"
                  title={lease.step}
                >
                  {lease.step}
                </span>
              ) : null}
              {lease.groupKey ? (
                <Badge variant="secondary">
                  {t("workspace:forest.leases.group", {
                    group: lease.groupKey,
                  })}
                </Badge>
              ) : null}
              <RelativeTime
                value={lease.expiresAt}
                className="text-muted-foreground text-xs"
              >
                {t("workspace:forest.leases.window", {
                  taken: formatRelativeTime(lease.acquiredAt),
                  expires: formatRelativeTime(lease.expiresAt),
                })}
              </RelativeTime>
              <Button
                size="xs"
                variant="ghost"
                disabled={release.isPending}
                onClick={() =>
                  release.mutate({ workspaceId, taskId: lease.taskId })
                }
              >
                <Hand aria-hidden="true" />
                {t("tasks:card.lease.release")}
              </Button>
            </li>
          ))}
        </ul>
      </ForestListState>
    </div>
  );
}
