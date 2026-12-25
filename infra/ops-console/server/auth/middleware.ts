import type { MiddlewareHandler } from 'hono'
import { getCookie } from 'hono/cookie'
import { apiError, roleAtLeast, type AppEnv, type Role } from '../http-types'
import { SESSION_COOKIE } from './session'
import { resolveActiveSession } from './sso'

const isMutating = (method: string) => method !== 'GET' && method !== 'HEAD'

/**
 * Сессия обязательна. Изменяющие запросы дополнительно требуют заголовок `X-Ops-Csrf: 1`:
 * вместе с SameSite=Strict это закрывает CSRF — кросс-сайтовая форма не может его поставить.
 * Для SSO-учётки изменяющее действие перед выполнением сверяется с платформой (OPSP-8).
 */
export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const mutating = isMutating(c.req.method)
  const resolved = await resolveActiveSession(getCookie(c, SESSION_COOKIE), { action: mutating })
  if (!resolved) throw apiError(401, 'Требуется вход')
  if (mutating && c.req.header('x-ops-csrf') !== '1') throw apiError(403, 'Нет CSRF-заголовка')
  if (resolved.throttled) throw apiError(503, 'Платформа временно ограничила сверку доступа — повторите через минуту')
  c.set('user', resolved.user)
  c.set('ssoOutage', resolved.outage)
  await next()
}

export function requireRole(min: Role): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const user = c.get('user')
    if (!roleAtLeast(user.role, min)) {
      throw apiError(403, min === 'owner' ? 'Только для владельца консоли' : 'Недостаточно прав: нужна роль оператора')
    }
    // Пока сверка с платформой идёт со сбоем, владельцу через платформу нельзя менять учётки, каналы,
    // настройки и агентов; до потолка работают перезапуск, алерты, инциденты, очередь и мёрж (OPSP-8, B1).
    if (min === 'owner' && isMutating(c.req.method) && user.sso && c.get('ssoOutage')) {
      throw apiError(503, 'Платформа не подтвердила доступ (сбой связи) — действия владельца через платформу временно запрещены')
    }
    await next()
  }
}
