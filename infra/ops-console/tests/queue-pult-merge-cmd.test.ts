/**
 * Команда мёржа на странице очереди: полный SHA в --match-head-commit и отказ собирать команду
 * по короткому или отсутствующему SHA (OPS-174).
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const clientJs = readFileSync(new URL('../server/queue/pult-client.js', import.meta.url), 'utf8')

function extractMergeCmdSource(): string {
  const start = clientJs.indexOf('function mergeCmd(d) {')
  const decl = clientJs.lastIndexOf('var FULL_SHA', start)
  const from = decl >= 0 ? decl : start
  const end = start >= 0 ? clientJs.indexOf('\n  function ', start + 1) : -1
  const src = start >= 0 && end > start ? clientJs.slice(from, end) : ''
  if (!src.includes('function mergeCmd')) throw new Error('Не удалось вырезать mergeCmd из pult-client.js: обновите маркер в тесте')
  return src
}

const src = extractMergeCmdSource()
const mergeCmd = new Function(`${src}; return mergeCmd`)() as (d: Record<string, unknown>) => string

const SHA = 'a'.repeat(40)

describe('«Пульт»: команда мёржа', () => {
  it('подставляет полный SHA и не добавляет несуществующий у gh флаг --base', () => {
    const cmd = mergeCmd({ pr: 42, repo: 'agolubenk/taibe', sha: SHA, mergeMethod: 'squash', base: 'release' })
    expect(cmd).toBe(`gh pr merge 42 --squash --match-head-commit ${SHA} -R agolubenk/taibe`)
    expect(cmd).toContain(`--match-head-commit ${SHA}`)
    expect(cmd).not.toContain('--base')
  })

  it('принимает полный SHA в верхнем регистре', () => {
    const cmd = mergeCmd({ pr: 42, sha: SHA.toUpperCase() })
    expect(cmd).toBe(`gh pr merge 42 --merge --match-head-commit ${SHA}`)
  })

  it('короткий SHA не превращается в команду', () => {
    expect(mergeCmd({ pr: 42, repo: 'agolubenk/taibe', sha: SHA.slice(0, 12) })).toBe('')
  })

  it('пункт без SHA не даёт команду', () => {
    expect(mergeCmd({ pr: 42, repo: 'agolubenk/taibe' })).toBe('')
  })

  it('пункт без полного SHA показывает пояснение вместо команды', () => {
    expect(src).not.toContain('String(d.sha).slice(0, 12)')
    expect(src).not.toContain('--base')
    expect(clientJs).toContain('В пункте нет полного SHA')
    expect(clientJs).toContain('it.commandNote')
  })
})
