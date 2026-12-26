/**
 * Сборка клиента страницы /queue: типизированные исходники server/queue/page-src/src/*.ts → JS-тексты
 * server/queue/page-src/generated.ts (их отдают page-*.ts, а page.ts кладёт в ассеты с хэшем).
 * Снятие типов — по узлам AST TypeScript (typescript.createSourceFile): текст исходника остаётся байт-в-байт
 * прежним (комментарии, маркеры oq-pure, отступы и var), поэтому счётчики/строки существующих проверок не ломаются.
 *   node scripts/build-queue-client.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = fileURLToPath(new URL('../server/queue/page-src/', import.meta.url))
const sources = [
  ['page-items.ts', 'PAGE_ITEMS'],
  ['page-clarify.ts', 'PAGE_CLARIFY'],
  ['page-render.ts', 'PAGE_RENDER'],
  ['page-waiting.ts', 'PAGE_WAITING'],
  ['page-grilling-ui.ts', 'PAGE_GRILLING_UI'],
  ['page-owner-items.ts', 'PAGE_OWNER_ITEMS'],
  ['page-work.ts', 'PAGE_WORK'],
  ['page-inbox-pure.ts', 'PAGE_INBOX_PURE'],
  ['page-work-charts.ts', 'PAGE_WORK_CHARTS'],
  ['page-work-report.ts', 'PAGE_WORK_REPORT'],
  ['page-header.ts', 'PAGE_HEADER'],
  ['page-compose.ts', 'PAGE_COMPOSE'],
  ['shim.ts', 'SHIM_SRC'],
  ['enhance.ts', 'ENHANCE_SRC'],
  ['files-pure.ts', 'FILES_PURE_SRC'],
  ['files-compose.ts', 'FILES_COMPOSE_SRC'],
  ['files-dom.ts', 'FILES_DOM_SRC'],
  ['lanes.ts', 'LANES_SRC'],
  ['products.ts', 'PRODUCTS_SRC'],
  ['reports.ts', 'REPORTS_SRC'],
  ['team-pure.ts', 'TEAM_PURE_SRC'],
  ['team-dom.ts', 'TEAM_DOM_SRC'],
  ['sessions-pure.ts', 'SESS_PURE_SRC'],
  ['sessions-dom.ts', 'SESS_DOM_SRC'],
  ['memos-pure.ts', 'MEMOS_PURE_SRC'],
  ['memos-dom.ts', 'MEMOS_DOM_SRC'],
  ['plan-now-pure.ts', 'PLAN_NOW_PURE_SRC'],
  ['plan-now-dom.ts', 'PLAN_NOW_DOM_SRC'],
]

/** Снимает типы с исходника, не меняя остальной текст: удаляет диапазоны `: Type` и маркеры export {}. */
function stripTypes(file, src) {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const ranges = []
  const cut = (node) => {
    if (!node) return
    let at = node.getStart(sf) - 1
    while (at >= 0 && /[\s]/.test(src[at])) at--
    if (at < 0 || src[at] !== ':') return
    if (at > 0 && src[at - 1] === '?') at--
    ranges.push([at, node.end])
  }
  const visit = (n) => {
    if (ts.isParameter(n) || ts.isVariableDeclaration(n) || ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n)) {
      if (n.type) cut(n.type)
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  let out = src
  for (const [a, b] of ranges.sort((x, y) => y[0] - x[0])) out = out.slice(0, a) + out.slice(b)
  return out.replace(/^\/\/ @ts-nocheck[^\n]*\n/m, '').replace(/\n?export \{\};\s*$/m, '')
}

const out = [
  '// Сгенерировано scripts/build-queue-client.mjs из page-src/src/*.ts — правки вносить в исходники и пересобирать.',
]
for (const [file, name] of sources) {
  const code = stripTypes(file, readFileSync(root + 'src/' + file, 'utf8'))
  out.push(`export const ${name}: string = ${JSON.stringify(code)}`)
}
writeFileSync(root + 'generated.ts', out.join('\n') + '\n')
console.log(`[queue-client] ${sources.length} модулей → page-src/generated.ts`)
