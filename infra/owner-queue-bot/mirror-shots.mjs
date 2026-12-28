// Скриншоты карточек «Ход работ»: какие карточки снимать и как пережить сбой одной из них.
// Скрытая карточка (`hidden`, например `#plan-cards`) в screenshot не попадает — Playwright ждёт её
// видимости до таймаута (Sentry TAIBE-OWNER-QUEUE-4). Отчёт по задачам идёт текстом, не картинкой.
export const SHOT_TIMEOUT = 20_000;

export function isShotCard({ title = '', visible = true } = {}) {
  return visible && !/^Отчёт/.test(String(title).trim());
}

export async function shotCard(locator, caption, log) {
  try {
    const buf = await locator.screenshot({ animations: 'disabled', timeout: SHOT_TIMEOUT });
    return { caption, buf };
  } catch (e) {
    log?.(`скриншот «${caption}» не вышел: ${e.message}`);
    return null;
  }
}
