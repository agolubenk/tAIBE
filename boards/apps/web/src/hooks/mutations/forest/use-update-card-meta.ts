import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import updateCardMeta from "@/fetchers/forest/update-card-meta";
import { forestKeys } from "@/hooks/queries/forest/forest-keys";
import { forestRefusal } from "@/lib/forest-refusal";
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
      // A category change publishes TASK_UPDATED (#598); the board reads the
      // card again with its category and drops or shows it (rule 4) without
      // a reload of the whole board. «My tasks» has no task events, so its
      // short list loads again for the new badge.
      if ("permanence" in patch) {
        void queryClient.invalidateQueries({ queryKey: ["assigned-tasks"] });
      }
      return queryClient.invalidateQueries({
        queryKey: forestKeys.card(workspaceId, taskId),
      });
    },
    onError: (error) => {
      const refusal = forestRefusal(error);
      const text = refusal ? PERMANENCE_REFUSALS[refusal.code] : undefined;
      toast.error(
        refusal && text
          ? t(text, { reason: refusal.reason })
          : error.message || t("tasks:card.toast.saveError"),
      );
    },
  });
}

export default useUpdateCardMeta;
