import { client } from "@kaneo/libs";
import { HttpError } from "@/lib/http-error";

// A point with an id is a stored one; a key left out keeps its stored key.
export type ModelPointPatch = {
  id?: string;
  baseUrl: string;
  model: string;
  models?: string[];
  key?: string | null;
};

export type NotebookModelPatch = {
  baseUrl?: string | null;
  model?: string | null;
  models?: string[] | null;
  embedModel?: string | null;
  dailyMax?: number | null;
  key?: string | null;
  chainVersion?: string;
  chain?: ModelPointPatch[] | null;
};

export async function updateNotebookModel(patch: NotebookModelPatch) {
  const response = await client.admin["notebook-model"].$put({ json: patch });
  if (!response.ok) throw await HttpError.fromResponse(response);
  return response.json();
}
