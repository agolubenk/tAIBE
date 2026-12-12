import { client } from "@kaneo/libs";
import { HttpError } from "@/lib/http-error";

export type BugLimits = {
  openBugs: number | null;
  weeklyGrowth: number | null;
};

async function setBugBalance(workspaceId: string, limits: BugLimits) {
  const response = await client.forest[":workspaceId"]["bug-balance"].$put({
    param: { workspaceId },
    json: limits,
  });
  if (!response.ok) throw await HttpError.fromResponse(response);
  return response.json();
}

export default setBugBalance;
