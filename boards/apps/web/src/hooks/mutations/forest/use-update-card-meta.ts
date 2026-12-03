import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import updateCardMeta from "@/fetchers/forest/update-card-meta";
import { forestKeys } from "@/hooks/queries/forest/forest-keys";
import { HttpError } from "@/lib/http-error";
import { toast } from "@/lib/toast";

// The refusals of a category write (TB-45 rules 1–3) say what to do, not the
// server's English text.
const PERMANENCE_REFUSALS: Record<string, string> = {
  approval_required: "tasks:card.permanence.errors.ownerDecision",
  owner_session_required: "tasks:card.permanence.errors.ownerDecision",
  final_status: "tasks:card.permanence.errors.finalStatus",
  permanence_invalid: "tasks:card.permanence.errors.invalid",
};

function useUpdateCardMeta(workspaceId: string, taskId: string) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: updateCardMeta,
    onSuccess: (_data, { patch }) => {
      toast.success(t("tasks:card.toast.saved"));
      // A category change publishes TASK_UPDATED with the category (#598), and
      // the board cache drops or shows the card from it (rule 4) without a
      // reload of the whole board. «My tasks» has no task events, so its
      // short list loads again for the new badge.
      if ("permanence" in patch) {
        void queryClient.invalidateQueries({ queryKey: ["assigned-tasks"] });
      }
      return queryClient.invalidateQueries({
        queryKey: forestKeys.card(workspaceId, taskId),
      });
    },
    onError: (error) => {
      const refusal =
        error instanceof HttpError && error.code
          ? PERMANENCE_REFUSALS[error.code]
          : undefined;
      toast.error(
        refusal
          ? t(refusal, { reason: error.message })
          : error.message || t("tasks:card.toast.saveError"),
      );
    },
  });
}

export default useUpdateCardMeta;
