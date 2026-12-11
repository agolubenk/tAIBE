import { useQuery } from "@tanstack/react-query";
import listPermanent from "@/fetchers/forest/list-permanent";
import { forestKeys } from "./forest-keys";

// Up to 200 cards (~60 KB before gzip): no polling, the tab reads again only
// when it opens after a minute or the window regains focus.
function usePermanent(workspaceId: string) {
  return useQuery({
    queryKey: [...forestKeys.all(workspaceId), "permanent"],
    queryFn: () => listPermanent(workspaceId),
    enabled: Boolean(workspaceId),
    staleTime: 60_000,
  });
}

export default usePermanent;
