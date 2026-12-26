// Покой зеркала (mirror-idle.mjs, frame-scripts.mjs): токен — только к консоли, анимации в зеркале мгновенные.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CALM_CSS, isConsoleUrl, originOf } from '../mirror-idle.mjs';
import { calmPage } from '../frame-scripts.mjs';

test('токен уходит только к консоли: её origin совпадает, внешние шрифты и порт — нет', () => {
  const origin = originOf('https://queue.hrhelper.space/queue');
  assert.equal(origin, 'https://queue.hrhelper.space');
  assert.equal(isConsoleUrl('https://queue.hrhelper.space/api/oq/v1/db/items', origin), true);
  assert.equal(isConsoleUrl('https://queue.hrhelper.space:8443/queue', origin), false);
  assert.equal(isConsoleUrl('https://fonts.googleapis.com/css2?family=Inter', origin), false);
  assert.equal(isConsoleUrl('http://queue.hrhelper.space/queue', origin), false);
  assert.equal(isConsoleUrl('не адрес', origin), false);
  assert.equal(originOf('не адрес'), '');
});

test('CSS покоя: анимации и переходы мгновенные, курсор не мигает', () => {
  assert.match(CALM_CSS, /animation-duration:\.001s!important/);
  assert.match(CALM_CSS, /transition-duration:\.001s!important/);
  assert.match(CALM_CSS, /caret-color:transparent!important/);
  assert.doesNotMatch(CALM_CSS, /animation:none|transition:none/, 'animationend таяния должен срабатывать');
});

test('стиль покоя ставится один раз на документ и переживает перерисовку', () => {
  const styles = [];
  const doc = {
    getElementById: (id) => styles.find((s) => s.id === id) || null,
    createElement: () => ({ id: '', textContent: '' }),
    head: { appendChild: (el) => { styles.push(el); } },
  };
  globalThis.document = doc;
  try {
    assert.equal(calmPage(CALM_CSS), true);
    assert.equal(calmPage(CALM_CSS), true);
    assert.equal(styles.length, 1);
    assert.equal(styles[0].id, 'oqb-calm');
    assert.equal(styles[0].textContent, CALM_CSS);
  } finally {
    delete globalThis.document;
  }
});
