import { client } from "@kaneo/libs";
import { HttpError } from "@/lib/http-error";

// Cards with a category by lane, urgent first, at most 200 (TB-45 rule 5).
async function listPermanent(workspaceId: string) {
  const response = await client.forest[":workspaceId"].permanent.$get({
    param: { workspaceId },
  });
  if (!response.ok) throw await HttpError.fromResponse(response);
  return response.json();
}

export default listPermanent;
