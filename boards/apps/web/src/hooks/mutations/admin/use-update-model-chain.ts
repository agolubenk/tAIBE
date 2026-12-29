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
import { HttpError } from "@/lib/http-error";
import { toast } from "@/lib/toast";
import { ChainChangedError } from "./chain-changed-error";
import { notebookModelSaveError } from "./notebook-model-save-error";
import { NOTEBOOK_MODEL_MUTATION_KEY } from "./use-update-notebook-model";

type ChainUpdate = { version: string; chain: ModelPointPatch[] };

// The API replaces the whole chain and takes the version last read: a page left
// open would otherwise remove a point added in another window, key included.
// A 409 means the chain moved on, so the page shows the stored one instead.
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
    mutationFn: async ({ version, chain }: ChainUpdate) => {
      try {
        return await updateNotebookModel({ chain, chainVersion: version });
      } catch (error) {
        if (
          error instanceof HttpError &&
          error.status === 409 &&
          error.code === "CHAIN_VERSION_STALE"
        ) {
          show(await getNotebookModel());
          throw new ChainChangedError();
        }
        throw error;
      }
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
