import { z } from "zod";
import type { ToolClient } from "../register.js";
import type { RegisterTool } from "../register-tool.js";
import { run } from "../register-tool.js";
import { forestCall, id } from "./request.js";

export function registerForestMemoryTools(
  registerTool: RegisterTool,
  client: ToolClient,
) {
  registerTool(
    "forest_get_memory_summary",
    {
      description:
        "Summarize claude-mem memory over a tree or an active sector of the forest (TB-113, C-3): give exactly one of treeId (the tree's root card id) or sectorId. At most 20 cards of the tree or sector with memory, newest activity first, each with its total exact-key match count and the newest title, never the text. pending counts the cards not asked within 3 s or while the Mac proxy was down. Same product boundary and stale copy as forest_get_card_memory; secrets in titles read [REDACTED:<kind>] for a token caller.",
      inputSchema: z.object({
        workspaceId: id,
        treeId: id.optional(),
        sectorId: id.optional(),
      }),
    },
    ({ workspaceId, treeId, sectorId }) =>
      run(async () => {
        if (Boolean(treeId) === Boolean(sectorId)) {
          throw new Error("Give exactly one of treeId and sectorId");
        }
        return forestCall(client, workspaceId, "/memory/summary", {
          query: { treeId, sectorId },
        });
      }),
  );
}
