/** «Команда» на /queue. Исходники — page-src/src/team-pure.ts и team-dom.ts. */
import { TEAM_DOM_SRC, TEAM_PURE_SRC } from './page-src/generated'

export const TEAM_PURE = TEAM_PURE_SRC
export const TEAM_DOM = TEAM_DOM_SRC
export const TEAM_JS = `(function () {\n  'use strict';\n${TEAM_PURE}\n${TEAM_DOM}\n})();`
