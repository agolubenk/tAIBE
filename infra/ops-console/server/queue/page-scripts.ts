/**
 * SHIM (подмена базы консоли) и ENHANCE (кнопки мёржа/перезапуска) страницы /queue.
 * Типизированные исходники — page-src/src/shim.ts и enhance.ts.
 */
import { DEFAULT_PRODUCT } from './product-boards'
import { ENHANCE_SRC, SHIM_SRC } from './page-src/generated'

export const SHIM_JS = SHIM_SRC.replace('__OQ_DEFAULT_PRODUCT__', JSON.stringify(DEFAULT_PRODUCT))
export const ENHANCE_JS = ENHANCE_SRC
