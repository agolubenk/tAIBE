import { lazy, Suspense, useState } from "react";
import { isForestOwnerRole } from "@/components/forest/forest-types";
import { authClient } from "@/lib/auth-client";
import type { ActorRollbackTarget } from "./actor-rollback-types";

// The panel is the owner's and opens rarely: its code loads on first open.
const ActorRollbackSheet = lazy(() =>
  import("./actor-rollback-sheet").then((module) => ({
    default: module.ActorRollbackSheet,
  })),
);

/**
 * R-023 (TB-43 S43-2): the entry of a page that lists actors. `open` is
 * undefined for anyone but the owner (the routes answer 403 to them), so the
 * rows show no action; `sheet` goes once into the page.
 */
export function useActorRollback(workspaceId: string | undefined) {
  const { data: session } = authClient.useSession();
  const [target, setTarget] = useState<ActorRollbackTarget | null>(null);
  const owner = isForestOwnerRole(session?.user?.role) && Boolean(workspaceId);
  const sheet =
    owner && workspaceId && target ? (
      <Suspense fallback={null}>
        <ActorRollbackSheet
          workspaceId={workspaceId}
          target={target}
          onClose={() => setTarget(null)}
        />
      </Suspense>
    ) : null;
  return { open: owner ? setTarget : undefined, sheet };
}
