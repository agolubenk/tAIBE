import { inArray, isNull, sql } from "drizzle-orm";
import db from "../database";
import { notebookChunkTable } from "../database/notebook-schema";
import { maskedSearchTexts } from "../notebook/chunk/masked-search";

const BATCH = 500;

// TB-206: a chunk written before the column keeps only the stored tsvector,
// the one with the secret. Every chunk without a value gets one here: the
// masked text for a chunk with a secret, the chunk's own text otherwise.
// Idempotent: once filled no row is left.
export async function migrateNotebookMaskedSearch() {
  const pending = await db
    .select({
      id: notebookChunkTable.id,
      sourceId: notebookChunkTable.sourceId,
    })
    .from(notebookChunkTable)
    .where(isNull(notebookChunkTable.searchMasked));
  if (!pending.length) return;
  const wanted = new Set(pending.map((row) => row.id));
  const rows = await db
    .select({
      id: notebookChunkTable.id,
      sourceId: notebookChunkTable.sourceId,
      heading: notebookChunkTable.heading,
      text: notebookChunkTable.text,
    })
    .from(notebookChunkTable)
    .where(
      inArray(notebookChunkTable.sourceId, [
        ...new Set(pending.map((row) => row.sourceId)),
      ]),
    )
    .orderBy(notebookChunkTable.sourceId, notebookChunkTable.ordinal);
  const bySource = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = bySource.get(row.sourceId) ?? [];
    list.push(row);
    bySource.set(row.sourceId, list);
  }
  const values: { id: string; text: string }[] = [];
  for (const list of bySource.values()) {
    const texts = maskedSearchTexts(list);
    list.forEach((row, index) => {
      if (!wanted.has(row.id)) return;
      values.push({
        id: row.id,
        text: texts[index] ?? `${row.heading} ${row.text}`,
      });
    });
  }
  for (let start = 0; start < values.length; start += BATCH) {
    await db.execute(sql`
      UPDATE ${notebookChunkTable} AS c
      SET search_masked = to_tsvector('russian', v.masked)
      FROM (VALUES ${sql.join(
        values
          .slice(start, start + BATCH)
          .map((row) => sql`(${row.id}, ${row.text})`),
        sql`, `,
      )}) AS v(id, masked)
      WHERE c.id = v.id
    `);
  }
  console.log(`🔎 Masked keyword search filled for ${values.length} chunk(s)`);
}
