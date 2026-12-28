import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import requestLeaseRelease from "@/fetchers/forest/request-lease-release";
import { forestKeys } from "@/hooks/queries/forest/forest-keys";
import { toast } from "@/lib/toast";

function useRequestLeaseRelease(workspaceId: string) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: requestLeaseRelease,
    onSuccess: (result) => {
      toast.success(
        result.expiresAt
          ? t("tasks:card.lease.releaseRequested")
          : t("tasks:card.lease.releaseFree"),
      );
      return queryClient.invalidateQueries({
        queryKey: forestKeys.all(workspaceId),
      });
    },
    onError: (error) => {
      toast.error(error.message || t("tasks:card.lease.releaseError"));
    },
  });
}

export default useRequestLeaseRelease;
