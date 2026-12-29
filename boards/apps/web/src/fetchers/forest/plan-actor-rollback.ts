import { client } from "@kaneo/libs";
import { HttpError } from "@/lib/http-error";

// R-023 rule 1: what a rollback of the actor's edits since `since` would do.
// The server writes nothing; the owner's session only.
async function planActorRollback({
  workspaceId,
  actor,
  since,
}: {
  workspaceId: string;
  actor: string;
  since: string;
}) {
  const response = await client.forest[":workspaceId"].actors[
    "rollback-plan"
  ].$post({ param: { workspaceId }, json: { actor, since } });
  if (!response.ok) throw await HttpError.fromResponse(response);
  return response.json();
}

export default planActorRollback;
