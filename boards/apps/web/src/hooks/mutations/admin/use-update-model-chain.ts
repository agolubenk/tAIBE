import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  getNotebookModel,
  type NotebookModelSettings,
} from "@/fetchers/admin/get-notebook-model";
import {
  type ModelPointPatch,
  updateNotebookModel,
} from "@/fetchers/admin/update-notebook-model";
import { NOTEBOOK_MODEL_QUERY_KEY } from "@/hooks/queries/admin/use-notebook-model";
import { toast } from "@/lib/toast";
import { ChainChangedError } from "./chain-changed-error";
import { notebookModelSaveError } from "./notebook-model-save-error";
import { NOTEBOOK_MODEL_MUTATION_KEY } from "./use-update-notebook-model";

type Chain = NotebookModelSettings["chain"];
type ChainUpdate = { seen: Chain; chain: ModelPointPatch[] };

const fingerprint = (chain: Chain) =>
  JSON.stringify(
    chain.map(({ id, baseUrl, model, models }) => [id, baseUrl, model, models]),
  );

// The API replaces the whole chain and knows no revision, so a page left open
// would remove a point added in another window, key included. The stored chain
// is read again before each save; if it moved on, the page shows it instead.
function useUpdateModelChain() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const show = (settings: NotebookModelSettings) =>
    queryClient.setQueriesData(
      { queryKey: NOTEBOOK_MODEL_QUERY_KEY },
      settings,
    );

  return useMutation({
    mutationKey: NOTEBOOK_MODEL_MUTATION_KEY,
    // The variables may hold a key: they are dropped when the save ends.
    gcTime: 0,
    mutationFn: async ({ seen, chain }: ChainUpdate) => {
      const stored = await getNotebookModel();
      if (fingerprint(stored.chain) !== fingerprint(seen)) {
        show(stored);
        throw new ChainChangedError();
      }
      return updateNotebookModel({ chain });
    },
    onSuccess: (settings) => {
      toast.success(t("settings:adminNotebookModel.toast.saved"));
      show(settings);
      queryClient.invalidateQueries({ queryKey: ["notebook"] });
    },
    onError: (error, { chain }) => {
      toast.error(t(notebookModelSaveError(error, { chain })));
    },
  });
}

export default useUpdateModelChain;
