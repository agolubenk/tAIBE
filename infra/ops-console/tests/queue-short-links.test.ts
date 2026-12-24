/**
 * Q-3: ссылки уведомлений на очередь — короткий адрес (QUEUE_DOMAIN), без него OPS_DOMAIN.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { consoleLink } from '../server/notify/dispatch'
import { getEnv, setEnvForTests } from '../server/env'
import { queuePublicUrl } from '../server/http-types'

const saved = { publicUrl: getEnv().publicUrl, allowedHosts: getEnv().allowedHosts }

describe('consoleLink на короткий адрес очереди (Q-3)', () => {
  afterEach(() => setEnvForTests(saved))

  it('очередь ведёт на короткий адрес, остальное — на адрес консоли', () => {
    setEnvForTests({ publicUrl: 'https://ops.test', allowedHosts: ['ops.test', 'queue.test'] })
    expect(consoleLink('/queue')).toBe('https://queue.test/queue')
    expect(consoleLink('/queue#work')).toBe('https://queue.test/queue#work')
    expect(consoleLink('/alerts?focus=1')).toBe('https://ops.test/alerts?focus=1')
    expect(consoleLink('/queue-assets')).toBe('https://ops.test/queue-assets')
  })

  it('QUEUE_DOMAIN пуст — запасной адрес консоли OPS_DOMAIN', () => {
    setEnvForTests({ publicUrl: 'https://ops.test', allowedHosts: ['ops.test'] })
    expect(consoleLink('queue')).toBe('https://ops.test/queue')
    expect(queuePublicUrl(['ops.test'], 'https://ops.test/')).toBe('https://ops.test')
    expect(queuePublicUrl([], 'https://ops.test')).toBe('https://ops.test')
  })
})
