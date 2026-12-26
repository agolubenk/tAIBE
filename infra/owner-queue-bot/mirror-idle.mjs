// Покой зеркала: долгая вкладка не должна тратить процессор вхолостую.
// Токен очереди идёт только к этой консоли: маршрут Playwright сужен с «**/*» до её origin, иначе через Node и
// перехват Chromium шли бы и внешние шрифты (Google Fonts), которых страница просит при каждой загрузке.
// CSS покоя делает анимации и переходы мгновенными, а курсор — неподвижным: страница в зеркале не перерисовывается
// и не держит композитор в работе (reducedMotion в Chromium выключает CSS-плавность, но 10-секундное таяние пункта
// остаётся живым — `oq-melt-flat` перекрашивает карточку каждый кадр). Длительность .001s, а не none: обработчик
// `animationend` страницы удаляет тающий пункт и перерисовывает его к выполненным, а не оставляет висеть навсегда.
export const CALM_CSS =
  '*,*::before,*::after{animation-duration:.001s!important;animation-delay:0s!important;transition-duration:.001s!important;transition-delay:0s!important}html{caret-color:transparent!important}';

/** Запрос идёт к консоли очереди (а не к внешнему источнику вроде шрифтов): только ему нужен заголовок с токеном. */
export function isConsoleUrl(url, origin) {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

export function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}
