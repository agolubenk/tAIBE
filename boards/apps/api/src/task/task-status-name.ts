import { sql } from "drizzle-orm";
import { columnTable, taskTable } from "../database/schema";

// The task's column name on its board. A task with no matching column has
// none; two columns may share a slug, so the task's own column wins.
export const taskStatusName = sql<string | null>`(
  select ${columnTable.name} from ${columnTable}
  where ${columnTable.projectId} = ${taskTable.projectId}
    and ${columnTable.slug} = ${taskTable.status}
  order by case when ${columnTable.id} = ${taskTable.columnId} then 0 else 1 end,
    ${columnTable.position}, ${columnTable.createdAt}, ${columnTable.id}
  limit 1
)`;
