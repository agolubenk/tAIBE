/** Секция «Сессии» на /queue. Исходники — page-src/src/sessions-pure.ts и sessions-dom.ts. */
import { SESS_DOM_SRC, SESS_PURE_SRC } from './page-src/generated'

export const SESS_PURE = SESS_PURE_SRC
export const SESS_DOM = SESS_DOM_SRC
export const SESSIONS_JS = `(function () {\n  'use strict';\n${SESS_PURE}\n${SESS_DOM}\n})();`
