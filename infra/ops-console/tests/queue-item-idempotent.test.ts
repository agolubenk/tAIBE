// Команды пунктов очереди: systemd-run с фиксированным --unit становится идемпотентным (stop + reset-failed перед
// запуском), чтобы повторное нажатие «Копировать» не падало с «Unit ... was already loaded».
import { beforeAll, describe, expect, it } from 'vitest'
import { freshApp } from './helpers'
import { createToken } from '../server/queue/auth'
import { idempotentCmd, systemdUnitNames } from '../server/queue/item-cmd'

type App = Awaited<ReturnType<typeof freshApp>>
let app: App
let agent: string

beforeAll(async () => {
  app = await freshApp()
  agent = (await createToken('idem-agent', ['read', 'agent'])).token
})

const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(`/api/oq/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${agent}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, json: (await res.json()) as Record<string, any> }
}

describe('idempotentCmd', () => {
  it('фиксированный --unit получает stop и reset-failed перед systemd-run', () => {
    const cmd = 'systemd-run --unit=ops20-probe --collect --pipe /opt/probe.sh'
    expect(systemdUnitNames(cmd)).toEqual(['ops20-probe'])
    expect(idempotentCmd(cmd)).toBe(
      'systemctl stop ops20-probe 2>/dev/null || true\nsystemctl reset-failed ops20-probe 2>/dev/null || true\n' + cmd,
    )
  })

  it('несколько юнитов и --unit с пробелом — оба чистятся; прелюдия стоит перед первой командой', () => {
    const cmd = 'echo start\nsystemd-run --unit tb-mem-stats /bin/a\nsystemd-run --unit ops20-probe /bin/b'
    expect(idempotentCmd(cmd)).toBe(
      'echo start\nsystemctl stop tb-mem-stats 2>/dev/null || true\nsystemctl reset-failed tb-mem-stats 2>/dev/null || true\n' +
      'systemd-run --unit tb-mem-stats /bin/a\n' +
      'systemctl stop ops20-probe 2>/dev/null || true\nsystemctl reset-failed ops20-probe 2>/dev/null || true\n' +
      'systemd-run --unit ops20-probe /bin/b',
    )
  })

  it('ssh-команда в кавычках: прелюдия внутри кавычек, а не локально на Mac', () => {
    const cmd = "ssh root@173.212.238.170 'systemd-run --unit=ops20-probe /opt/probe.sh'"
    expect(idempotentCmd(cmd)).toBe(
      "ssh root@173.212.238.170 'systemctl stop ops20-probe 2>/dev/null || true; systemctl reset-failed ops20-probe 2>/dev/null || true; systemd-run --unit=ops20-probe /opt/probe.sh'",
    )
  })

  it('base64-команда: прелюдия добавляется внутри расшифрованной строки', () => {
    const inner = 'set -u\nsystemd-run --unit=tb-mem-stats /opt/t-boards/mem-stats.sh sample'
    const cmd = 'echo ' + Buffer.from(inner, 'utf8').toString('base64') + ' | base64 -d | bash'
    const fixed = idempotentCmd(cmd)
    expect(fixed).not.toBe(cmd)
    const token = /echo (\S+) \| base64 -d \| bash/.exec(fixed)![1]!
    const decoded = Buffer.from(token, 'base64').toString('utf8')
    expect(decoded).toContain('systemctl stop tb-mem-stats 2>/dev/null || true')
    expect(decoded).toContain('systemctl reset-failed tb-mem-stats 2>/dev/null || true')
    expect(idempotentCmd(fixed)).toBe(fixed)
  })

  it('команда в after/after2 тоже нормализуется', () => {
    const fixed = idempotentCmd('systemd-run --unit=ops20-probe /bin/x')
    expect(fixed).toContain('systemctl reset-failed ops20-probe')
  })

  it('динамические имена ($STAMP, ${...}) не трогаем; уже исправленная команда не дублируется', () => {
    expect(idempotentCmd('systemd-run --unit=tb-$STAMP /bin/a')).toBe('systemd-run --unit=tb-$STAMP /bin/a')
    expect(idempotentCmd('systemd-run --unit="tb-${ID}" /bin/a')).toBe('systemd-run --unit="tb-${ID}" /bin/a')
    const fixed = 'systemctl stop tb-mem-stats ops20-probe && systemctl reset-failed tb-mem-stats ops20-probe\nsystemd-run --unit=tb-mem-stats /bin/a\nsystemd-run --unit=ops20-probe /bin/b'
    expect(idempotentCmd(fixed)).toBe(fixed)
  })
})

describe('сервер нормализует команды пунктов items', () => {
  it('PUT/PATCH и чтение: systemd-run с фиксированным юнитом получает прелюдию', async () => {
    const put = await call('PUT', '/db/items/s-idem-1', {
      data: { kind: 'server', title: 'Замер', cmd: 'systemd-run --unit=ops20-probe /opt/probe.sh', cmd2: 'echo ok' },
    })
    expect(put.status).toBe(200)
    expect(put.json.data.cmd).toContain('systemctl stop ops20-probe 2>/dev/null || true')
    expect(put.json.data.cmd2).toBe('echo ok')

    const patch = await call('PATCH', '/db/items/s-idem-1', { data: { cmd2: 'systemd-run --unit=tb-mem-stats /bin/stats' } })
    expect(patch.status).toBe(200)
    expect(patch.json.data.cmd2).toContain('systemctl reset-failed tb-mem-stats')
    expect(patch.json.data.cmd2).toContain('systemd-run --unit=tb-mem-stats /bin/stats')

    const got = await call('GET', '/db/items/s-idem-1')
    expect(got.json.data.cmd2).toContain('systemctl stop tb-mem-stats')
  })
})
