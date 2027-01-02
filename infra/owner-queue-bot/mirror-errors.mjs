// Общая ошибка «зеркало очереди не готово» для обоих транспортов (Chromium и RPC): bot.mjs и watch.mjs
// различают её по reason (auth — токен не принят, timeout/network — консоль не ответила).
export class NotReadyError extends Error {
  constructor(message, reason) { super(message); this.reason = reason; }
}

// Штатная недоступность консоли или хранилища — не поломка кода: владелец видит ⏳, сторож бьёт в cron-пульс.
// В Sentry как ошибку не шлём (TAIBE-OWNER-QUEUE-8: «pg: error connecting to server» на миг недоступной базе).
export const isExpectedOutage = (e) => e instanceof NotReadyError;
