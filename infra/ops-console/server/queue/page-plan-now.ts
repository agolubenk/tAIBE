/** «План сейчас» на /queue. Исходники — page-src/src/plan-now-pure.ts и plan-now-dom.ts. */
import { PLAN_NOW_DOM_SRC, PLAN_NOW_PURE_SRC } from './page-src/generated'

export const PLAN_NOW_PURE = PLAN_NOW_PURE_SRC
export const PLAN_NOW_DOM = PLAN_NOW_DOM_SRC
export const PLAN_NOW_JS = `(function () {\n  'use strict';\n${PLAN_NOW_PURE}\n${PLAN_NOW_DOM}\n})();`
