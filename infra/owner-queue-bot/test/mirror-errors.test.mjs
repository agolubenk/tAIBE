// Штатная недоступность консоли (NotReadyError) — не ошибка кода: в Sentry как исключение не уходит.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NotReadyError, isExpectedOutage } from '../mirror-errors.mjs';

test('isExpectedOutage: NotReadyError — штатный сбой связи, обычная ошибка — нет', () => {
  assert.equal(isExpectedOutage(new NotReadyError('Хранилище очереди временно недоступно — повторите позже', 'http')), true);
  assert.equal(isExpectedOutage(new NotReadyError('Консоль недоступна: fetch failed', 'network')), true);
  assert.equal(isExpectedOutage(new Error('pg: error connecting to server')), false);
  assert.equal(isExpectedOutage(null), false);
  assert.equal(isExpectedOutage('строка'), false);
});
