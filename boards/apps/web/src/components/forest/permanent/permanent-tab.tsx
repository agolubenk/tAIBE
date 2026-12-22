import { useTranslation } from "react-i18next";
import usePermanent from "@/hooks/queries/forest/use-permanent";
import { ForestListState } from "../forest-list-state";
import type { ForestPermanentLane } from "../forest-types";
import { PulseSection } from "../pulse-section";
import { PermanentCard } from "./permanent-card";

const LANES: readonly ForestPermanentLane[] = [
  "check",
  "periodic",
  "focus",
  "accepted",
];

// TB-45 rule 5: the permanent questions of a workspace in four lanes, urgent
// first. One request feeds all four; each lane shows its own loading, error
// and empty state (acceptance 6). Two columns on a wide screen, one on a phone.
export function PermanentTab({ workspaceId }: { workspaceId: string }) {
  const { t } = useTranslation();
  const permanent = usePermanent(workspaceId);
  const lanes = permanent.data?.lanes;
  // A lane the answer lacks (an older API) is empty, not a TypeError.
  const shown = lanes
    ? LANES.reduce((sum, lane) => sum + (lanes[lane]?.length ?? 0), 0)
    : 0;
  const total = permanent.data?.total ?? 0;

  return (
    <div className="flex flex-col gap-4">
      {total > shown ? (
        <p className="text-muted-foreground text-xs">
          {t("workspace:forest.permanent.cut", { shown, total })}
        </p>
      ) : null}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {LANES.map((lane) => (
          <PulseSection
            key={lane}
            title={t(`workspace:forest.permanent.lanes.${lane}`)}
            count={lanes?.[lane]?.length}
          >
            <ForestListState
              isLoading={permanent.isLoading}
              isError={permanent.isError}
              onRetry={() => void permanent.refetch()}
              isEmpty={!lanes?.[lane]?.length}
              empty={t(`workspace:forest.permanent.empty.${lane}`)}
            >
              <ul className="flex flex-col gap-1.5">
                {lanes?.[lane]?.map((card) => (
                  <PermanentCard
                    key={card.taskId}
                    workspaceId={workspaceId}
                    card={card}
                  />
                ))}
              </ul>
            </ForestListState>
          </PulseSection>
        ))}
      </div>
    </div>
  );
}
