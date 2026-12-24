import { useState } from "react";
import { isForestOwnerRole } from "@/components/forest/forest-types";
import { lazyPart } from "@/components/ui/lazy-part";
import { Spinner } from "@/components/ui/spinner";
import { authClient } from "@/lib/auth-client";
import type { ActorRollbackTarget } from "./actor-rollback-types";

// The panel is the owner's and opens rarely: its code loads on first open.
// On a slow network the spinner answers the press until the chunk arrives.
const ActorRollbackSheet = lazyPart(
  async () => {
    const module = await import("./actor-rollback-sheet");
    return { default: module.ActorRollbackSheet };
  },
  <Spinner className="fixed inset-0 z-50 m-auto size-6" />,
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
      <ActorRollbackSheet
        workspaceId={workspaceId}
        target={target}
        onClose={() => setTarget(null)}
      />
    ) : null;
  return { open: owner ? setTarget : undefined, sheet };
}
