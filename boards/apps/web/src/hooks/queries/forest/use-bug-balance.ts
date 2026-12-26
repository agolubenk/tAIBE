import { useQuery } from "@tanstack/react-query";
import getBugBalance from "@/fetchers/forest/get-bug-balance";
import { forestKeys } from "./forest-keys";

function useBugBalance(workspaceId: string) {
  return useQuery({
    queryKey: [...forestKeys.all(workspaceId), "bug-balance"],
    queryFn: () => getBugBalance(workspaceId),
    enabled: Boolean(workspaceId),
    refetchInterval: 60_000,
  });
}

export default useBugBalance;
