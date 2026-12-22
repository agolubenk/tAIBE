import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  addPortion,
  EMPTY_TOTALS,
  portionStep,
  type RollbackTotals,
} from "@/components/forest/actor-rollback/rollback-totals";
import rollbackActor from "@/fetchers/forest/rollback-actor";
import { forestKeys } from "@/hooks/queries/forest/forest-keys";
import { forestRefusal } from "@/lib/forest-refusal";

export type RollbackPhase =
  | "idle"
  | "running"
  | "done"
  // A network or server error: what went back stays, «Continue» goes on.
  | "stopped"
  // A portion put nothing back: the next call would repeat it forever.
  | "stuck"
  // 409 plan_changed: the panel builds the plan again (rule 4).
  | "changed"
  // 409 actor_active: the agent or key was turned on again (rule 3).
  | "refused";

export type RollbackRun = {
  phase: RollbackPhase;
  // The plan's revert count when the run started: N of «X of N».
  total: number;
  totals: RollbackTotals;
  error: string | null;
  // The request got no answer: `error` is the browser's own English text.
  offline: boolean;
};

const IDLE: RollbackRun = {
  phase: "idle",
  total: 0,
  totals: EMPTY_TOTALS,
  error: null,
  offline: false,
};

type Next = { since: string; expectEdits: number };

// R-023 rules 4 and 5 (TB-43 S43-2): calls the rollback portion by portion
// until nothing remains. One run at a time: a second press while a call is
// in flight does nothing. Closing the panel stops after the current portion.
// After a write, 409 plan_changed or 409 actor_active the forest reads
// refresh, the plan with them (the plan key sits under the forest prefix).
function useActorRollbackRun({
  workspaceId,
  actor,
}: {
  workspaceId: string;
  actor: string;
}) {
  const queryClient = useQueryClient();
  const [run, setRun] = useState<RollbackRun>(IDLE);
  const busy = useRef(false);
  const alive = useRef(true);
  const resumeFrom = useRef<Next | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const loop = useCallback(
    async ({ since, expectEdits }: Next) => {
      if (busy.current) return;
      busy.current = true;
      resumeFrom.current = null;
      setRun((current) => ({
        ...current,
        phase: "running",
        error: null,
        offline: false,
      }));
      let expect = expectEdits;
      let wrote = false;
      let stale = false;
      try {
        while (alive.current) {
          const portion = await rollbackActor({
            workspaceId,
            actor,
            since,
            expectEdits: expect,
          });
          wrote = true;
          const step = portionStep(portion);
          setRun((current) => ({
            ...current,
            totals: addPortion(current.totals, portion),
            phase: step.kind === "next" ? "running" : step.kind,
          }));
          if (step.kind !== "next") break;
          expect = step.expectEdits;
        }
      } catch (error) {
        resumeFrom.current = { since, expectEdits: expect };
        const refusal = forestRefusal(error);
        const phase: RollbackPhase =
          refusal?.code === "plan_changed"
            ? "changed"
            : refusal?.code === "actor_active"
              ? "refused"
              : "stopped";
        setRun((current) => ({
          ...current,
          phase,
          error:
            refusal?.reason ??
            (error instanceof Error ? error.message : String(error)),
          offline: error instanceof TypeError,
        }));
        // The plan's status or count moved: build it again.
        stale = phase === "changed" || phase === "refused";
      } finally {
        busy.current = false;
        if (wrote || stale) {
          void queryClient.invalidateQueries({
            queryKey: forestKeys.all(workspaceId),
          });
        }
        if (wrote) {
          void queryClient.invalidateQueries({ queryKey: ["tasks"] });
          void queryClient.invalidateQueries({ queryKey: ["task"] });
        }
      }
    },
    [actor, queryClient, workspaceId],
  );

  const start = useCallback(
    (next: Next) => {
      if (busy.current) return;
      setRun({ ...IDLE, total: next.expectEdits });
      void loop(next);
    },
    [loop],
  );

  const resume = useCallback(() => {
    if (resumeFrom.current) void loop(resumeFrom.current);
  }, [loop]);

  const reset = useCallback(() => {
    if (!busy.current) setRun(IDLE);
  }, []);

  return { run, start, resume, reset };
}

export default useActorRollbackRun;
