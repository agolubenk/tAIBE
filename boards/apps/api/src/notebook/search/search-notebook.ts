import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import db from "../../database";
import {
  type NotebookSourceKind,
  notebookChunkTable,
  notebookSourceTable,
} from "../../database/notebook-schema";
import { isWorkerOnline, requestQueryEmbedding } from "../embed/embed-queue";
import { decodeEmbedding } from "../embed/embedding-codec";
import { notebookEmbedModel } from "../../notebook-model/effective-notebook-model";
import { maskChunkEdges, textNear } from "../chunk/mask-chunk-edges";
import { fuseRanks, type RankedList } from "./fuse-ranks";
import { loadVectorIndex, nearestChunks } from "./vector-index";

const CANDIDATES = 20;
// TB-196: keyword candidates a token caller's search reads and ranks by the
// text it reads. Hidden chunks are rare (27 of 6612 in the synced docs);
// the cap stops planted secret chunks from making one search read the
// whole corpus.
const KEYWORD_SCAN_MAX = 200;
// Longer than one worker batch, short enough that a stuck worker costs the
// reader a few seconds of keyword-only results, not a hang.
export const QUERY_EMBED_WAIT_MS = 4_000;

export type SearchMode = "hybrid" | "keyword";
type MatchedBy = "vector" | "keyword";

export type NotebookHit = {
  chunkId: string;
  source: { kind: NotebookSourceKind; ref: string; title: string };
  heading: string;
  text: string;
  score: number;
  matchedBy: MatchedBy[];
};

export async function searchNotebook(input: {
  workspaceId: string;
  query: string;
  limit: number;
  mode: SearchMode;
  // A caller that already read the settings passes the model along.
  embedModel?: string;
  // A caller with a token (API key, agent key, MCP session), TB-196.
  tokenCaller?: boolean;
  // The text leaves the board, for a caller with a token (the default) or
  // for a model: its secrets are masked, also one cut at a chunk edge
  // (TB-203).
  masked?: boolean;
}): Promise<{ mode: SearchMode; results: NotebookHit[] }> {
  const wantVectors =
    input.mode === "hybrid" && isWorkerOnline(input.workspaceId);
  const [keywordIds, vectorIds] = await Promise.all([
    input.tokenCaller
      ? visibleKeywordCandidates(input.workspaceId, input.query)
      : keywordCandidates(input.workspaceId, input.query),
    wantVectors
      ? vectorCandidates(input.workspaceId, input.query, input.embedModel)
      : Promise.resolve(null),
  ]);
  const lists: RankedList<MatchedBy>[] = [{ by: "keyword", ids: keywordIds }];
  if (vectorIds) lists.unshift({ by: "vector", ids: vectorIds });
  const fused = fuseRanks(lists).slice(0, input.limit);
  const rows = await loadHits(
    input.workspaceId,
    fused.map(({ id }) => id),
    input.masked ?? Boolean(input.tokenCaller),
  );
  const byId = new Map(rows.map((row) => [row.chunkId, row]));
  const results = fused.flatMap((hit) => {
    const row = byId.get(hit.id);
    return row ? [{ ...row, score: hit.score, matchedBy: hit.matchedBy }] : [];
  });
  return { mode: vectorIds ? "hybrid" : "keyword", results };
}

// TB-196: a caller with a token reads a chunk masked (the route masks the
// response, TB-143). So its keyword search reads the same text: the stored
// tsvector for a chunk with no secret, the stored one of the masked text
// for a chunk with one (`search_masked`, TB-206). Candidates, their rank
// and the cap come from that text alone: with the stored vector a guess at
// a secret moved a chunk into the window above the cap and pushed a
// visible one out (backend lens #388 N1, boards lens).
//
// The whole query is judged on that text, negations too: the secret is not
// there for any guess, so `staging -<guess>` answers alike for a right and
// a wrong guess. A marker is a space in the masked text (backend lens #388
// B1), so no marker word matches.
async function visibleKeywordCandidates(workspaceId: string, query: string) {
  const seen = sql`coalesce(${notebookChunkTable.searchMasked}, ${notebookChunkTable.search})`;
  const tsquery = sql`websearch_to_tsquery('russian', ${query})`;
  const matches = or(
    sql`${notebookChunkTable.searchMasked} @@ ${tsquery}`,
    and(
      isNull(notebookChunkTable.searchMasked),
      sql`${notebookChunkTable.search} @@ ${tsquery}`,
    ),
  );
  const rows = await db
    .select({ id: notebookChunkTable.id })
    .from(notebookChunkTable)
    .where(and(eq(notebookChunkTable.workspaceId, workspaceId), matches))
    .orderBy(sql`ts_rank(${seen}, ${tsquery}) desc`, notebookChunkTable.id)
    .limit(KEYWORD_SCAN_MAX + 1);
  if (rows.length > KEYWORD_SCAN_MAX) {
    // The query is not logged: it can hold a guess at a secret.
    console.warn("Notebook search stopped at the scan cap of keyword hits", {
      workspaceId,
      rows: KEYWORD_SCAN_MAX,
    });
  }
  return rows.slice(0, CANDIDATES).map(({ id }) => id);
}

async function keywordCandidates(workspaceId: string, query: string) {
  const tsquery = sql`websearch_to_tsquery('russian', ${query})`;
  const rows = await db
    .select({ id: notebookChunkTable.id })
    .from(notebookChunkTable)
    .where(
      and(
        eq(notebookChunkTable.workspaceId, workspaceId),
        sql`${notebookChunkTable.search} @@ ${tsquery}`,
      ),
    )
    .orderBy(
      sql`ts_rank(${notebookChunkTable.search}, ${tsquery}) desc`,
      notebookChunkTable.id,
    )
    .limit(CANDIDATES);
  return rows.map(({ id }) => id);
}

// Null means no vector ranking this time; the caller says so in `mode`.
async function vectorCandidates(
  workspaceId: string,
  query: string,
  embedModel?: string,
) {
  const vector = await requestQueryEmbedding(
    workspaceId,
    query,
    QUERY_EMBED_WAIT_MS,
  );
  if (!vector) return null;
  const index = await loadVectorIndex(
    workspaceId,
    embedModel ?? (await notebookEmbedModel()),
  );
  if (!index) return null;
  return nearestChunks(index, decodeEmbedding(vector), CANDIDATES).map(
    ({ id }) => id,
  );
}

async function loadHits(workspaceId: string, ids: string[], masked: boolean) {
  if (!ids.length) return [];
  const near = (step: -1 | 1) =>
    masked ? textNear(step) : sql<string | null>`null`;
  const rows = await db
    .select({
      chunkId: notebookChunkTable.id,
      heading: notebookChunkTable.heading,
      text: notebookChunkTable.text,
      before: near(-1),
      after: near(1),
      kind: notebookSourceTable.kind,
      ref: notebookSourceTable.ref,
      title: notebookSourceTable.title,
    })
    .from(notebookChunkTable)
    .innerJoin(
      notebookSourceTable,
      eq(notebookSourceTable.id, notebookChunkTable.sourceId),
    )
    .where(
      and(
        eq(notebookChunkTable.workspaceId, workspaceId),
        inArray(notebookChunkTable.id, ids),
      ),
    );
  return rows.map(({ kind, ref, title, before, after, ...row }) => ({
    ...row,
    text: masked
      ? maskChunkEdges(row.text, before ?? "", after ?? "").text
      : row.text,
    source: { kind, ref, title },
  }));
}
