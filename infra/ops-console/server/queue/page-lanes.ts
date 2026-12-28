/** Группировка «Хода работ» на /queue. Исходник — page-src/src/lanes.ts. */
import { DEFAULT_PRODUCT, PRODUCT_BOARDS } from './product-boards'
import { LANES_SRC } from './page-src/generated'

export const LANES_JS = LANES_SRC
  .replace('__OQ_DEFAULT_PRODUCT__', JSON.stringify(DEFAULT_PRODUCT))
  .replace('__OQ_PRODUCT_BOARDS__', JSON.stringify(PRODUCT_BOARDS))
