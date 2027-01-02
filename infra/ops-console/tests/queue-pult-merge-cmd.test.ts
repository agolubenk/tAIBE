/**
 * Команда мёржа на странице очереди: полный SHA в --match-head-commit и отказ собирать команду
 * по короткому или отсутствующему SHA (OPS-174).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const clientJs = readFileSync(join(process.cwd(), 'server/queue/pult-client.js'), 'utf8')
const src = clientJs.match(/  var FULL_SHA = [\s\S]*?\n  function mergeCmd\(d\) \{[\s\S]*?\n  \}/)?.[0] ?? ''
const mergeCmd = new Function(`${src}; return mergeCmd`)() as (d: Record<string, unknown>) => string

const SHA = 'a'.repeat(40)

describe('«Пульт»: команда мёржа', () => {
  it('подставляет полный SHA и не добавляет несуществующий у gh флаг --base', () => {
    const cmd = mergeCmd({ pr: 42, repo: 'agolubenk/taibe', sha: SHA, mergeMethod: 'squash', base: 'release' })
    expect(cmd).toBe(`gh pr merge 42 --squash --match-head-commit ${SHA} -R agolubenk/taibe`)
    expect(cmd).toContain(`--match-head-commit ${SHA}`)
    expect(cmd).not.toContain('--base')
  })

  it('короткий SHA не превращается в команду', () => {
    expect(mergeCmd({ pr: 42, repo: 'agolubenk/taibe', sha: SHA.slice(0, 12) })).toBe('')
  })

  it('пункт без SHA не даёт команду', () => {
    expect(mergeCmd({ pr: 42, repo: 'agolubenk/taibe' })).toBe('')
  })

  it('пункт без полного SHA показывает пояснение вместо команды', () => {
    expect(clientJs).toContain('function mergeCmd(d)')
    expect(clientJs).toContain('В пункте нет полного SHA')
    expect(clientJs).toContain('it.commandNote')
    expect(clientJs).not.toContain('.slice(0, 12)')
  })
})
