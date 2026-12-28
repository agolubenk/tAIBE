import { client } from "@kaneo/libs";
import { HttpError } from "@/lib/http-error";

async function requestLeaseRelease({
  workspaceId,
  taskId,
}: {
  workspaceId: string;
  taskId: string;
}) {
  const response = await client.forest[":workspaceId"].leases[
    "request-release"
  ].$post({
    param: { workspaceId },
    json: { taskId },
  });
  if (!response.ok) throw await HttpError.fromResponse(response);
  return response.json();
}

export default requestLeaseRelease;
