import { client } from "@kaneo/libs";
import { HttpError } from "@/lib/http-error";

async function getBugBalance(workspaceId: string) {
  const response = await client.forest[":workspaceId"]["bug-balance"].$get({
    param: { workspaceId },
  });
  if (!response.ok) throw await HttpError.fromResponse(response);
  return response.json();
}

export default getBugBalance;
