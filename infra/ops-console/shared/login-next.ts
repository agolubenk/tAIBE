/**
 * Куда вернуть после входа (`/login?next=…` или state.from у RequireSession). Только путь этого же сайта:
 * открытый редирект на чужой хост, обход через «..» и петля на /login исключены. `/queue` рисует сервер,
 * а не SPA: переход на неё — полной загрузкой страницы, не роутером.
 */
export const LOGIN_NEXT_PATHS: readonly string[] = ['/queue', '/queue/pult']

const LOGIN_NEXT_PREFIXES = ['/queue', '/alerts', '/incidents', '/deploys', '/monitoring', '/infrastructure', '/events', '/reports', '/settings', '/sentry', '/emergency']

export const safeLoginNext = (value: unknown): string | null => {
  if (typeof value !== 'string' || value.length > 500) return null
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\') || value.includes('\\')) return null
  if (/[\r\n]/.test(value) || /(^|\/)\.\.(\/|$)/.test(value)) return null
  const path = value.split(/[?#]/, 1)[0] ?? ''
  if (path === '/' || /^\/api(\/|$)/.test(path) || /^\/login(\/|$)/.test(path)) return null
  return LOGIN_NEXT_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`)) ? value : null
}
