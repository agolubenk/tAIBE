/** Отчёты на /queue. Исходник — page-src/src/reports.ts. */
import { DEFAULT_PRODUCT } from './product-boards'
import { REPORTS_SRC } from './page-src/generated'

export const REPORTS_JS = REPORTS_SRC.replace('__OQ_DEFAULT_PRODUCT__', JSON.stringify(DEFAULT_PRODUCT))
