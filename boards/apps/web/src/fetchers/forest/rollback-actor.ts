import { client } from "@kaneo/libs";
import { HttpError } from "@/lib/http-error";

// R-023 rules 4 and 5: one portion of up to 200 edits. `expectEdits` is the
// plan's revert count on the first call and `remaining` of the previous
// answer after it; a larger count on the server answers 409 plan_changed.
async function rollbackActor({
  workspaceId,
  actor,
  since,
  expectEdits,
}: {
  workspaceId: string;
  actor: string;
  since: string;
  expectEdits: number;
}) {
  const response = await client.forest[":workspaceId"].actors.rollback.$post({
    param: { workspaceId },
    json: { actor, since, expectEdits },
  });
  if (!response.ok) throw await HttpError.fromResponse(response);
  return response.json();
}

export default rollbackActor;
