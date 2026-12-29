import { asc, gt, sql } from "drizzle-orm";
import db from "../database";
import { notebookChunkTable } from "../database/notebook-schema";
import { dataMigrationTable } from "../database/schema";
import { maskedSearchTexts } from "../notebook/chunk/masked-search";
import { withJobLease } from "../scheduler/leader-lock";

const LEASE = "notebook-masked-search";
const MARKER = "notebook-masked-search-v1";
const SOURCES_PER_BATCH = 50;
const WRITE_BATCH = 500;

// TB-206: a chunk written before the column keeps only the stored tsvector,
// the one with the secret. A chunk with a secret gets the tsvector of its
// masked text here; a chunk without one stays NULL, so its `search` reads as
// is. Sources are walked by id in batches (neighbours of a chunk live in one
// source) and the work runs under a lease, so a rollout with several
// instances does it once. A marker in data_migration stops later starts.
export async function migrateNotebookMaskedSearch() {
  await withJobLease(
    LEASE,
    async () => {
      const filled = await backfill();
      await db
        .insert(dataMigrationTable)
        .values({ id: MARKER })
        .onConflictDoNothing();
      if (filled) {
        console.log(`🔎 Masked keyword search filled for ${filled} chunk(s)`);
      }
    },
    () => {},
  );
}

async function backfill(): Promise<number> {
  const [done] = await db
    .select({ id: dataMigrationTable.id })
    .from(dataMigrationTable)
    .where(sql`${dataMigrationTable.id} = ${MARKER}`);
  if (done) return 0;

  let lastSourceId: string | null = null;
  let filled = 0;
  let pending: { id: string; text: string }[] = [];

  const flush = async () => {
    const batch = pending.splice(0, WRITE_BATCH);
    if (!batch.length) return;
    await db.execute(sql`
      UPDATE ${notebookChunkTable} AS c
      SET search_masked = to_tsvector('russian', v.masked)
      FROM (VALUES ${sql.join(
        batch.map((row) => sql`(${row.id}, ${row.text})`),
        sql`, `,
      )}) AS v(id, masked)
      WHERE c.id = v.id
    `);
    filled += batch.length;
  };

  for (;;) {
    const sources = await db
      .selectDistinct({ id: notebookChunkTable.sourceId })
      .from(notebookChunkTable)
      .where(
        lastSourceId === null
          ? undefined
          : gt(notebookChunkTable.sourceId, lastSourceId),
      )
      .orderBy(asc(notebookChunkTable.sourceId))
      .limit(SOURCES_PER_BATCH);
    if (!sources.length) break;
    for (const { id } of sources) {
      const chunks = await db
        .select({
          id: notebookChunkTable.id,
          heading: notebookChunkTable.heading,
          text: notebookChunkTable.text,
        })
        .from(notebookChunkTable)
        .where(sql`${notebookChunkTable.sourceId} = ${id}`)
        .orderBy(asc(notebookChunkTable.ordinal));
      const texts = maskedSearchTexts(chunks);
      chunks.forEach((chunk, index) => {
        const text = texts[index];
        if (text != null) pending.push({ id: chunk.id, text });
      });
      while (pending.length >= WRITE_BATCH) await flush();
    }
    lastSourceId = sources[sources.length - 1]?.id ?? null;
    if (sources.length < SOURCES_PER_BATCH) break;
  }
  while (pending.length) await flush();
  return filled;
}
