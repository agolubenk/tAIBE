import type { Context } from 'hono'
import type { AppEnv } from '../http-types'
import { PROTOTYPES } from '../queue/prototypes'

const NAME = /^[a-z0-9-]+\.html$/

export function publicPrototype(c: Context<AppEnv>) {
  const name = c.req.param('name') ?? ''
  const html = PROTOTYPES[name]
  if (!NAME.test(name) || html === undefined) return c.json({ error: 'Не найдено' }, 404)
  c.header('Cache-Control', 'public, max-age=300')
  c.header('X-Frame-Options', 'SAMEORIGIN')
  return c.html(html)
}
