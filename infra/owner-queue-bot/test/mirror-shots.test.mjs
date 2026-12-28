// Скриншоты «Хода работ» (mirror-shots.mjs): скрытая карточка не снимается (TAIBE-OWNER-QUEUE-4),
// отчёт — текстом, сбой одной карточки не срывает остальные.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SHOT_TIMEOUT, isShotCard, shotCard } from '../mirror-shots.mjs';

test('isShotCard: скрытая карточка (hidden) пропускается, видимая — снимается', () => {
  assert.equal(isShotCard({ title: 'Карточки t-boards в плане', visible: false }), false);
  assert.equal(isShotCard({ title: 'Диаграмма Ганта (предварительная)', visible: true }), true);
  assert.equal(isShotCard({ title: 'Отчёт по задачам', visible: true }), false);
  assert.equal(isShotCard({}), true);
});

test('shotCard: снимает с покоем анимаций и потолком времени; таймаут одной карточки — null и строка в лог', async () => {
  const opts = [];
  const ok = await shotCard({ screenshot: async (o) => { opts.push(o); return Buffer.from('png'); } }, 'Гант', () => {});
  assert.deepEqual(ok, { caption: 'Гант', buf: Buffer.from('png') });
  assert.deepEqual(opts[0], { animations: 'disabled', timeout: SHOT_TIMEOUT });

  const logs = [];
  const failed = await shotCard({ screenshot: async () => { throw new Error('Timeout 1000ms exceeded.'); } }, 'План', (m) => logs.push(m));
  assert.equal(failed, null);
  assert.match(logs[0], /«План» не вышел: Timeout/);
});
