import { client } from "@kaneo/libs";
import type { InferResponseType } from "hono/client";
import { HttpError } from "@/lib/http-error";
import { loadBoardPages } from "./load-board-pages";

async function getTasks(
  projectId: string,
  signal?: AbortSignal,
  onProgress?: (
    board: InferResponseType<
      (typeof client)["task"]["tasks"][":projectId"]["$get"],
      200
    >["data"],
  ) => void,
) {
  return loadBoardPages(
    async (page, relatedPage) => {
      const response = await client.task.tasks[":projectId"].$get(
        {
          param: { projectId },
          // A permanent question never closes and lives on the «Постоянные»
          // tab, not in a column (TB-45 rule 4). This list feeds every view
          // of the project: board, backlog, calendar, gantt.
          query: {
            page: String(page),
            limit: "100",
            permanence: "none",
            ...(relatedPage ? { relatedPage: String(relatedPage) } : {}),
          },
        },
        { init: { signal } },
      );
      if (!response.ok)
        throw new HttpError(response.status, "Failed to fetch tasks");
      return response.json();
    },
    signal,
    onProgress,
  );
}
export default getTasks;
