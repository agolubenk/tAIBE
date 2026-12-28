/**
 * Скрипт страницы /queue — один IIFE, собранный из модулей по разделам (общая область видимости замыкания,
 * порядок определений прежний). Модули экспортируют JS-текст; чистые функции «Хода работ» и формы — между
 * маркерами oq-pure:start и oq-pure:end (page-work.ts … page-inbox-pure.ts).
 */
import { PAGE_ITEMS } from './page-items'
import { PAGE_CLARIFY } from './page-clarify'
import { PAGE_RENDER } from './page-render'
import { PAGE_WAITING } from './page-waiting'
import { PAGE_GRILLING_UI } from './page-grilling-ui'
import { PAGE_OWNER_ITEMS } from './page-owner-items'
import { PAGE_WORK } from './page-work'
import { PAGE_INBOX_PURE } from './page-inbox-pure'
import { PAGE_WORK_CHARTS } from './page-work-charts'
import { PAGE_WORK_REPORT } from './page-work-report'
import { PAGE_HEADER } from './page-header'
import { PAGE_COMPOSE } from './page-compose'

export const PAGE_SCRIPT =
  '(function () {\n' +
  PAGE_ITEMS +
  PAGE_CLARIFY +
  PAGE_RENDER +
  PAGE_WAITING +
  PAGE_GRILLING_UI +
  PAGE_OWNER_ITEMS +
  PAGE_WORK +
  PAGE_INBOX_PURE +
  PAGE_WORK_CHARTS +
  PAGE_WORK_REPORT +
  PAGE_HEADER +
  PAGE_COMPOSE +
  '})();'
