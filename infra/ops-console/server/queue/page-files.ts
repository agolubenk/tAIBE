/**
 * Вложения страницы /queue: отправка, сводка, карточки. Типизированные исходники — page-src/src/files-*.ts.
 */
import { FILES_COMPOSE_SRC, FILES_DOM_SRC, FILES_PURE_SRC } from './page-src/generated'

export const FILES_PURE = FILES_PURE_SRC
export const FILES_DOM = FILES_DOM_SRC.replace('__OQ_FILES_COMPOSE__', FILES_COMPOSE_SRC)
export const FILES_JS = `(function () {\n  'use strict';\n${FILES_PURE}\n${FILES_DOM}\n})();`
