/** Подключение Sentry к консоли: DSN из SENTRY_DSN или общих настроек («Sentry: DSN»). */
import { getEnv } from './env'
import { getGeneralSettings } from './settings/store'
import { configureSentry } from './lib/sentry'

export async function initSentry(): Promise<void> {
  const env = getEnv()
  let dsn = env.sentryDsn
  if (!dsn) {
    try {
      dsn = (await getGeneralSettings()).sentryDsn.trim() || undefined
    } catch {
      dsn = undefined
    }
  }
  configureSentry(
    dsn
      ? {
          dsn,
          environment: env.sentryEnvironment,
          release: env.sentryRelease,
          serverName: 'ops-console',
          tracesSampleRate: env.sentryTracesSampleRate,
        }
      : null,
  )
}
