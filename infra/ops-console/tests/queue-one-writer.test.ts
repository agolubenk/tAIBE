/**
 * Один путь записи очереди (TB-153, docs/specs/owner-queue-move.md §5.3 п. 1): в oq_docs, oq_events и oq_files пишет
 * только server/queue/oq-write.ts, и время с остальными DEFAULT-значениями ставит он, а не БД. Иначе после переезда в
 * Postgres два хранилища получат разные строки, и сверка с историей разойдутся.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { freshApp } from './helpers'
import { getDb } from '../server/db/client'
import { oqDocs, oqEvents, oqFiles } from '../server/db/schema'
import { oqWrite } from '../server/queue/oq-write'
import { changeItemProduct } from '../server/queue/product-change'
import { deleteDoc, importDoc, logEvent, writeDoc, type Actor } from '../server/queue/store'

const SERVER = fileURLToPath(new URL('../server', import.meta.url))
const WRITER = join(SERVER, 'queue', 'oq-write.ts')
const OQ_DRIZZLE = ['oqDocs', 'oqEvents', 'oqFiles', 'oqPgDocs', 'oqPgEvents', 'oqPgFiles']
const OQ_GETTER = /\b(?:const|let|var)\s+(\w+)\s*=\s*(?:qDocs|qEvents|qFiles)\(\)/g
const SQL_WRITE = /\b(insert\s+into|update|delete\s+from)\s+(?:["`]?oq["`]?\s*\.\s*["`]?|["`]?oq_)(docs|events|files)\b/i
const TABLES = /\b(oqDocs|oqEvents|oqFiles|oqPgDocs|oqPgEvents|oqPgFiles)\b|\boq[._](docs|events|files)\b/
const TRANSACTION = /\.transaction\(/

/**
 * Запись drizzle в таблицы очереди, в том числе через псевдоним: `const docs = qDocs(); tx.insert(docs)`. Прямые
 * имена и `qDocs()` разбираются, псевдонимы собираются из исходника (ревью TB-28: прежний шаблон такое пропускал).
 */
function hasDrizzleWrite(src: string): boolean {
  const aliases = [...src.matchAll(OQ_GETTER)].map((m) => m[1]!)
  const names = [...OQ_DRIZZLE, ...aliases, 'qDocs\\(\\)', 'qEvents\\(\\)', 'qFiles\\(\\)']
  const re = new RegExp(`\\.(insert|update|delete)\\(\\s*(?:${names.join('|')})\\s*[),]`)
  return re.test(src)
}

const tsFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
  )

describe('один путь записи: исходники', () => {
  it('мимо oq-write.ts в таблицы очереди никто не пишет и пишущих транзакций не открывает', () => {
    const offenders = tsFiles(SERVER)
      .filter((f) => f !== WRITER)
      .flatMap((f) => {
        const src = readFileSync(f, 'utf8')
        const hits: string[] = []
        if (hasDrizzleWrite(src) || SQL_WRITE.test(src)) hits.push('запись в oq_*')
        if (TABLES.test(src) && TRANSACTION.test(src)) hits.push('своя транзакция рядом с oq_*')
        return hits.map((h) => `${relative(SERVER, f)}: ${h}`)
      })
    expect(offenders).toEqual([])
  })

  it('шаблоны ловят настоящий код: на самом oq-write.ts они срабатывают', () => {
    const src = readFileSync(WRITER, 'utf8')
    // Запись документов и журнала идёт через таблицы активного хранилища (qDocs/qEvents), вложения — сырым INSERT в
    // таблицу первичного хранилища: qTable('files') даёт oq_files или oq.files.
    expect(hasDrizzleWrite('await tx.insert(oqDocs).values(x)')).toBe(true)
    expect(hasDrizzleWrite('await tx.delete(qFiles()).where(c)')).toBe(true)
    expect(hasDrizzleWrite('const docs = qDocs(); await tx.insert(docs).values(x)')).toBe(true)
    expect(hasDrizzleWrite('await tx.insert(oqPgDocs).values(x)')).toBe(true)
    expect(hasDrizzleWrite('await tx.update(oqPgEvents).set(x)')).toBe(true)
    expect(SQL_WRITE.test('INSERT INTO oq.docs (collection, id) VALUES (x, y)')).toBe(true)
    expect(SQL_WRITE.test('insert into "oq"."events" values (1)')).toBe(true)
    expect(SQL_WRITE.test('DELETE FROM oq.files WHERE id = x')).toBe(true)
    expect([/\.insert\(docs\)/.test(src), /\.insert\(events\)/.test(src), /INSERT INTO \$\{table\}/.test(src), TRANSACTION.test(src)]).toEqual([true, true, true, true])
  })

  // Зеркало, копия и сверка (oq-mirror.ts, oq-copy.ts, oq-raw.ts) пишут строки первичного/второго хранилища напрямую:
  // это обслуживание хранилища по спеке §5.3–5.4, а не путь записи API. Список закрыт: новый файл с записью в oq_*
  // попадёт в скан как нарушитель.
  it('обслуживание хранилища — только известные модули', () => {
    const allowed = new Set(['oq-raw.ts', 'oq-mirror.ts', 'oq-copy.ts'])
    const mutates = /rawExec\(|raw\.(upsertDoc|upsertEvent|upsertFileRow|deleteDocRow|deleteFileRow)\(/
    const rawWriters = tsFiles(join(SERVER, 'queue')).filter((f) => mutates.test(readFileSync(f, 'utf8')))
    expect(rawWriters.map((f) => f.split('/').pop()).sort()).toEqual(['oq-copy.ts', 'oq-mirror.ts', 'oq-raw.ts'])
    expect(rawWriters.every((f) => allowed.has(f.split('/').pop()!))).toBe(true)
  })

  // Q-36: тело события длиннее предела — валидный маркер, а не JSON, разрезанный посередине. logEvent проверяет
  // queue-history-truncated.test.ts; событие merge (github.ts) пишется мимо logEvent, поэтому — скан.
  it('тело события не режется посередине: нет slice(0, 20_000), событие merge идёт через eventAfterJson', () => {
    const cut = tsFiles(SERVER).filter((f) => /\.slice\(\s*0\s*,\s*20_?000\s*\)/.test(readFileSync(f, 'utf8')))
    expect(cut.map((f) => relative(SERVER, f))).toEqual([])
    expect(readFileSync(join(SERVER, 'queue', 'github.ts'), 'utf8')).toMatch(/action: 'merge', afterJson: eventAfterJson\(after\)/)
  })
})

describe('один путь записи: время и значения по умолчанию', () => {
  // Часы JS сдвинуты в 2001 год, а DEFAULT SQLite (unixepoch) берёт настоящее время: строка с меткой 2001 года
  // значит, что метку поставил путь записи. Подменяется только Date — таймеры шлюза записи работают как обычно.
  const T = new Date('2001-02-03T04:05:06.789Z')
  const owner: Actor = { name: 'one-writer', scopes: ['owner'], products: '*' }

  beforeAll(async () => {
    await freshApp()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T)
  })
  afterAll(() => {
    vi.useRealTimers()
  })

  it('документ, событие и вложение получают время транзакции, а не DEFAULT БД', async () => {
    const decision = { kind: 'decision', title: 'один писатель', options: [{ id: 'a', label: 'A' }], source: 'test' }
    await writeDoc(owner, 'items', 'd-one-writer', decision, { merge: false })
    await writeDoc(owner, 'checks', 'd-one-writer', { done: true, at: T.toISOString() }, { merge: true })
    await changeItemProduct(owner, 'd-one-writer', 'taibe', 'проверка одного писателя')
    expect(await importDoc('work', 'w-one-writer', { title: 'импорт' }, 'one-writer-import')).toBe('added')
    await deleteDoc(owner, 'work', 'w-one-writer')
    await logEvent('one-writer', 'deploy', 'main', 'redeploy', undefined, null)
    const file = { id: 'f-one-writer', itemId: 'd-one-writer', name: 'a.txt', kind: 'text', mime: 'text/plain', size: 1, sha256: 'a'.repeat(64), createdBy: 'one-writer' }
    expect(await oqWrite((w) => w.insertFileIfRoom(file, { maxPerItem: 5, capBytes: 1_000_000 }))).toBe(true)

    const db = getDb()
    const docs = await db.select().from(oqDocs).where(inArray(oqDocs.id, ['d-one-writer']))
    expect(docs.map((d) => [d.collection, d.createdAt.getTime(), d.updatedAt.getTime()]).sort()).toEqual([
      ['checks', T.getTime(), T.getTime()],
      ['items', T.getTime(), T.getTime()],
    ])
    const events = await db.select().from(oqEvents).where(inArray(oqEvents.actor, ['one-writer', 'one-writer-import']))
    // set, update, product ×4 (пункт и ответ — в обоих продуктах), import, delete, redeploy
    expect(events.map((e) => e.action).sort()).toEqual(['delete', 'import', 'product', 'product', 'product', 'product', 'redeploy', 'set', 'update'])
    expect(events.filter((e) => e.at.getTime() !== T.getTime())).toEqual([])
    const [row] = await db.select().from(oqFiles).where(inArray(oqFiles.id, ['f-one-writer']))
    expect(row?.createdAt.getTime()).toBe(T.getTime())
  })
})
