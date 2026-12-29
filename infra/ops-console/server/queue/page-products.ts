/** Выбор продукта на /queue. Исходник — page-src/src/products.ts. */
import { DEFAULT_PRODUCT } from './product-boards'
import { PRODUCTS_SRC } from './page-src/generated'

export const PRODUCTS_JS = PRODUCTS_SRC.replace('__OQ_DEFAULT_PRODUCT__', JSON.stringify(DEFAULT_PRODUCT))
