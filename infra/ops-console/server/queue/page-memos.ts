/** «Памятки» на /queue. Исходники — page-src/src/memos-pure.ts и memos-dom.ts. */
import { MEMOS_DOM_SRC, MEMOS_PURE_SRC } from './page-src/generated'

export const MEMOS_PURE = MEMOS_PURE_SRC
export const MEMOS_DOM = MEMOS_DOM_SRC
export const MEMOS_JS = `(function () {\n  'use strict';\n${MEMOS_PURE}\n${MEMOS_DOM}\n})();`
