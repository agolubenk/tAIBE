/**
 * Подключение Sentry к консоли: два приёмника — очередь задач (taibe-owner-queue) и ops-панель
 * (taibe-ops-console). DSN — из env (SENTRY_DSN / SENTRY_OPS_DSN) или из общих настроек.
 * Если DSN панели не задан, её события идут в приёмник очереди (и наоборот) — старое поведение.
 */
import { getEnv } from './env'
import { decryptSecret } from './lib/crypto'
import { configureSentry } from './lib/sentry'
import { getGeneralSettings, getSentrySettings } from './settings/store'

export async function initSentry(): Promise<void> {
  const env = getEnv()
  let general: { sentryDsn: string; sentryOpsDsn: string } | null = null
  try {
    general = await getGeneralSettings()
  } catch {
    general = null
  }
  const common = {
    environment: env.sentryEnvironment,
    release: env.sentryRelease,
    serverName: 'ops-console',
    tracesSampleRate: env.sentryTracesSampleRate,
  }
  const queueDsn = env.sentryDsn || general?.sentryDsn || undefined
  const opsDsn = env.sentryOpsDsn || general?.sentryOpsDsn || undefined
  configureSentry(queueDsn ? { dsn: queueDsn, ...common } : null, 'queue')
  configureSentry(opsDsn ? { dsn: opsDsn, ...common } : null, 'ops')
}

/** Токен Sentry API для чтения issue: SENTRY_API_TOKEN или зашифрованный из настроек «Sentry». */
export async function sentryApiToken(): Promise<string | undefined> {
  const env = getEnv()
  if (env.sentryApiToken) return env.sentryApiToken
  try {
    const s = await getSentrySettings()
    if (!s.tokenEnc) return undefined
    return decryptSecret(s.tokenEnc)
  } catch {
    return undefined
  }
}
