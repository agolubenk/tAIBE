import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import setBugBalance, {
  type BugLimits,
} from "@/fetchers/forest/set-bug-balance";
import { forestKeys } from "@/hooks/queries/forest/forest-keys";
import { toast } from "@/lib/toast";

function useSetBugBalance(workspaceId: string) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (limits: BugLimits) => setBugBalance(workspaceId, limits),
    onSuccess: (balance) => {
      queryClient.setQueryData(
        [...forestKeys.all(workspaceId), "bug-balance"],
        balance,
      );
      toast.success(t("workspace:forest.pulse.bugBalance.saved"));
    },
    onError: (error) => {
      toast.error(
        error.message || t("workspace:forest.pulse.bugBalance.saveError"),
      );
    },
  });
}

export default useSetBugBalance;
