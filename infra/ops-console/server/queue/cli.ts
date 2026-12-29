/**
 * Управление очередью задач на сервере консоли (`npm run oq -- <команда>`):
 *   token-create <имя> <области через запятую: read,agent,owner> [продукты через запятую, по умолчанию hr-helper;
 *                у owner не указывать — он видит все]            — выпустить токен (показывается один раз)
 *   token-list                                                   — токены без секретов
 *   token-revoke <id>                                            — отозвать
 *   merge-token                                                  — токен GitHub для мёржей: читается из stdin
 *   import <папка выгрузки>                                      — история артефакта (checks/ items/ work/ *.json)
 *   copy <sqlite|pg> <sqlite|pg>                                 — копия хранилища очереди целиком (TB-28, §5.4): sqlite → pg и обратно
 *   verify <sqlite|pg> <sqlite|pg>                               — сверка двух хранилищ без записи (0 расхождений → код 0)
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { runMigrations } from '../db/migrate'
import { encryptSecret } from '../lib/crypto'
import { getGithubSettings, writeSetting } from '../settings/store'
import { createToken, listTokens, revokeToken } from './auth'
import { listProducts } from './products'
import { type Actor, COLLECTIONS, importDoc, movePlanDocs, type Scope } from './store'
import { copyStore, diffStores, formatReport, reportStore } from './oq-copy'
import type { Side } from './oq-raw'

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const ch of process.stdin) chunks.push(ch as Buffer)
  return Buffer.concat(chunks).toString('utf8').trim()
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2)
  await runMigrations()
  switch (cmd) {
    case 'token-create': {
      const [name, scopes, products] = args
      if (!name || !scopes) throw new Error('token-create <имя> <read,agent,owner | notify> [продукты]')
      const t = await createToken(name, scopes.split(',').map((s) => s.trim()) as Scope[], {
        products: products ? products.split(',').map((s) => s.trim()) : undefined,
      })
      console.log(`Токен #${t.id} «${name}» (${scopes}; ${products ?? 'по умолчанию'}) — сохраните сейчас, повторно не показывается:\n${t.token}`)
      return
    }
    case 'token-list':
      for (const t of await listTokens()) console.log(`#${t.id}\t${t.name}\t${t.scopes}\t${t.products}\t${t.revoked ? 'отозван' : t.expiresAt && t.expiresAt.getTime() <= Date.now() ? 'истёк' : 'активен'}\tдо: ${t.expiresAt?.toISOString() ?? 'бессрочно'}\tпоследний раз: ${t.lastUsedAt?.toISOString() ?? '—'}`)
      return
    case 'token-revoke': {
      const ok = await revokeToken(Number(args[0]))
      console.log(ok ? 'Отозван.' : 'Нет такого активного токена.')
      return
    }
    case 'merge-token': {
      const token = await readStdin()
      if (!/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(token)) throw new Error('Ожидается токен GitHub (github_pat_… или ghp_…) в stdin')
      const gh = await getGithubSettings()
      await writeSetting('github', { ...gh, mergeTokenEnc: encryptSecret(token) })
      console.log('Токен для мёржей сохранён (зашифрован).')
      return
    }
    case 'import': {
      const dir = args[0]
      if (!dir || !statSync(dir).isDirectory()) throw new Error('import <папка выгрузки с checks/ items/ work/>')
      const products = await listProducts()
      for (const col of COLLECTIONS) {
        const sub = join(dir, col)
        const files = (() => { try { return readdirSync(sub).filter((f) => f.endsWith('.json')) } catch { return [] } })()
        const counts = { added: 0, kept: 0, invalid: 0 }
        const bad: string[] = []
        for (const f of files) {
          const id = f.slice(0, -5)
          const res = await importDoc(col, id, JSON.parse(readFileSync(join(sub, f), 'utf8')) as Record<string, unknown>, 'import:artifact', products)
          counts[res]++
          if (res === 'invalid') bad.push(id)
        }
        console.log(`${col}: добавлено ${counts.added}, уже было ${counts.kept}, не прошло проверку ${counts.invalid}${bad.length ? ` (${bad.slice(0, 10).join(', ')})` : ''}`)
      }
      return
    }
    case 'copy':
    case 'verify': {
      const side = (v: string | undefined): Side => {
        if (v !== 'sqlite' && v !== 'pg') throw new Error(`${cmd} <sqlite|pg> <sqlite|pg> — источник и цель (${v ?? '—'})`)
        return v
      }
      const [from, to] = [side(args[0]), side(args[1])]
      if (from === to) throw new Error(`${cmd}: источник и цель совпадают`)
      if (cmd === 'verify') {
        // Последовательно: reportStore(sqlite) считает SHA-256 по большой базе и блокирует event loop — при
        // параллельном чтении pg-клиент не успевал подключиться за 5 с (Connection terminated due to connection timeout).
        const a = await reportStore(from)
        const b = await reportStore(to)
        console.log(formatReport(a))
        console.log(formatReport(b))
        const d = await diffStores(from, to)
        console.log(`расхождений: документов нет/различаются ${d.docsMissing.length}/${d.docsDiffer.length}; события ${d.events.differ ? 'различаются' : 'совпадают'} (${d.events.count[0]}/${d.events.count[1]}, max ${d.events.max[0]}/${d.events.max[1]}); вложений различаются ${d.filesDiffer.length}`)
        if (d.docsMissing.length || d.docsDiffer.length || d.events.differ || d.filesDiffer.length) process.exitCode = 1
        return
      }
      const r = await copyStore(from, to)
      console.log(formatReport(r.from))
      console.log(formatReport(r.to))
      const d = r.after
      const bad = d.docsMissing.length + d.docsDiffer.length + d.filesDiffer.length + (d.events.differ ? 1 : 0)
      console.log(bad ? `после копии расхождений: ${bad}` : 'копия сверена: 0 расхождений')
      if (bad) process.exitCode = 1
      return
    }
    case 'move-plan-docs': {
      // TB-211: строки плана и фокус продукта из полосы HR в его полосу. По умолчанию пробный прогон.
      const owner: Actor = { name: 'oq-cli', scopes: ['owner'], products: '*' }
      const moves = await movePlanDocs(owner, { dryRun: !args.includes('--apply') })
      for (const m of moves) console.log(`${m.collection}/${m.id}: ${m.from} → ${m.to}`)
      console.log(moves.length === 0 ? 'Нечего переносить.' : args.includes('--apply') ? `Перенесено ${moves.length}.` : `К переносу ${moves.length}; повторите с --apply.`)
      return
    }
    default:
      console.log('Команды: token-create <имя> <области> · token-list · token-revoke <id> · merge-token (stdin) · import <папка> · copy <sqlite|pg> <sqlite|pg> · verify <sqlite|pg> <sqlite|pg> · move-plan-docs [--apply]')
  }
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (e) => {
    console.error(`Ошибка: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  },
)
