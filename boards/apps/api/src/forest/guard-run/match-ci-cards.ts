import { and, asc, eq, sql } from "drizzle-orm";
import db from "../../database";
import { cardMetaTable } from "../../database/forest-schema";

// A run touches at most this many cards: one workflow is the guard of a few
// cards, and the route stays bounded however the cards are set up.
export const CI_MATCH_LIMIT = 50;

// GitHub sends the workflow as ".github/workflows/ci.yml@refs/heads/main".
// A card names it by the path or by the file name (rule 7).
export function workflowRefs(path: string): string[] {
  const clean = path.replace(/@.*$/, "");
  const file = clean.slice(clean.lastIndexOf("/") + 1);
  return [...new Set([clean, file].filter((ref) => ref.length > 0))];
}

// TB-45 rule 7: the check cards of the workspace whose guard is this
// workflow of this repo (repo without case). Ascending task id: the caller
// locks the cards in this order, so a run on 2+ cards and its repeat after a
// timeout do not lock each other.
export async function matchCiCards(input: {
  workspaceId: string;
  repo: string;
  path: string;
}): Promise<string[]> {
  const refs = workflowRefs(input.path);
  if (refs.length === 0) return [];
  const guard = sql`${cardMetaTable.permanenceParams} -> 'guard'`;
  const rows = await db
    .select({ taskId: cardMetaTable.taskId })
    .from(cardMetaTable)
    .where(
      and(
        eq(cardMetaTable.workspaceId, input.workspaceId),
        eq(cardMetaTable.permanence, "check"),
        sql`${guard} ->> 'kind' = 'ci'`,
        sql`lower(${guard} ->> 'repo') = ${input.repo.toLowerCase()}`,
        sql`${guard} ->> 'ref' in (${sql.join(
          refs.map((ref) => sql`${ref}`),
          sql`, `,
        )})`,
      ),
    )
    .orderBy(asc(cardMetaTable.taskId))
    .limit(CI_MATCH_LIMIT);
  return rows.map((row) => row.taskId);
}
