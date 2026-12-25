import { useQuery } from "@tanstack/react-query";
import getCardMemory from "@/fetchers/forest/get-card-memory";
import { forestKeys } from "./forest-keys";

// no-product-map is configuration (CLAUDE_MEM_PROJECTS): it does not change
// without a deploy, so polling it wastes 30 requests an hour for every open
// card (TB-255). The app turns refetching on mount off by default, so this one
// is turned on here: a reopened card still notices a redeploy that fixed the
// map.
export function memoryRefetchInterval(query: {
  state: { data?: { reason?: string | null } };
}): number | false {
  return query.state.data?.reason === "no-product-map" ? false : 120_000;
}

// The memory proxy lives on a Mac that may sleep; the API answers from its copy
// then, so a slow refresh is enough.
function useCardMemory(workspaceId: string, taskId: string, enabled = true) {
  return useQuery({
    queryKey: [...forestKeys.card(workspaceId, taskId), "memory"],
    queryFn: () => getCardMemory(workspaceId, taskId),
    enabled: enabled && Boolean(workspaceId && taskId),
    refetchOnMount: true,
    refetchInterval: memoryRefetchInterval,
  });
}

export default useCardMemory;
