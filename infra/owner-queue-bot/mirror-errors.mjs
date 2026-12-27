// Общая ошибка «зеркало очереди не готово» для обоих транспортов (Chromium и RPC): bot.mjs и watch.mjs
// различают её по reason (auth — токен не принят, timeout/network — консоль не ответила).
export class NotReadyError extends Error {
  constructor(message, reason) { super(message); this.reason = reason; }
}
