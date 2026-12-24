/**
 * Схема очереди владельца в Postgres досок (TB-28, docs/specs/owner-queue-move.md §5.1): `oq.docs`, `oq.events`,
 * `oq.files`. Колонки — как в schema-queue.ts, время — bigint мс, data_json — text. Схему создаёт миграция досок
 * (0085_t_boards_oq_schema.sql); консоль пишет в неё под ролью `oq_console`.
 */
import { bigint, customType, index, integer, pgSchema, primaryKey, text, uniqueIndex } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'

const ts = (name: string) =>
  customType<{ data: Date; driverData: string | number }>({
    dataType: () => 'bigint',
    toDriver: (value: Date) => value.getTime(),
    fromDriver: (value: string | number) => new Date(Number(value)),
  })(name)

export const oqSchema = pgSchema('oq')

export const oqPgDocs = oqSchema.table(
  'docs',
  {
    collection: text('collection').notNull(),
    id: text('id').notNull(),
    dataJson: text('data_json').notNull(),
    version: integer('version').notNull(),
    createdAt: ts('created_at').notNull(),
    updatedAt: ts('updated_at').notNull(),
    updatedBy: text('updated_by').notNull(),
    product: text('product').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.collection, t.id] }),
    index('idx_oq_docs_updated').on(t.collection, t.updatedAt),
    index('idx_oq_docs_product').on(t.collection, t.product, t.updatedAt, t.version),
  ],
)

export const oqPgEvents = oqSchema.table(
  'events',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
    at: ts('at').notNull(),
    actor: text('actor').notNull(),
    collection: text('collection').notNull(),
    docId: text('doc_id').notNull(),
    action: text('action').notNull(),
    beforeJson: text('before_json'),
    afterJson: text('after_json'),
    product: text('product'),
  },
  (t) => [index('idx_oq_events_doc').on(t.collection, t.docId, t.at), index('idx_oq_events_at').on(t.at)],
)

export const oqPgFiles = oqSchema.table(
  'files',
  {
    id: text('id').primaryKey(),
    itemId: text('item_id').notNull(),
    name: text('name').notNull(),
    kind: text('kind').notNull(),
    mime: text('mime').notNull(),
    size: integer('size').notNull(),
    sha256: text('sha256').notNull(),
    createdAt: ts('created_at').notNull(),
    createdBy: text('created_by').notNull(),
    deletedAt: ts('deleted_at'),
    deletedReason: text('deleted_reason'),
  },
  (t) => [index('idx_oq_files_item').on(t.itemId), uniqueIndex('idx_oq_files_item_sha').on(t.itemId, t.sha256).where(sql`deleted_at IS NULL`)],
)
