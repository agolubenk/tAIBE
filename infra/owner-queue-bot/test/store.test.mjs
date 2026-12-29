// Queued address of the bot: short queue.hrhelper.space by default, OPS_DOMAIN when QUEUE_DOMAIN is empty (Q-3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'oqb-store-'));
process.env.OQB_HOME = home;
const { DEFAULT_ARTIFACT, LEGACY_ARTIFACT, Store, classicArtifact, defaultArtifact } = await import('../store.mjs');

test.after(() => rmSync(home, { recursive: true, force: true }));

test('address by default: short queue.hrhelper.space, OPS_DOMAIN when QUEUE_DOMAIN is empty', () => {
  assert.equal(defaultArtifact({}), 'https://queue.hrhelper.space/queue/classic');
  assert.equal(defaultArtifact({ QUEUE_DOMAIN: 'q.test' }), 'https://q.test/queue/classic');
  assert.equal(defaultArtifact({ QUEUE_DOMAIN: '', OPS_DOMAIN: 'ops.test' }), 'https://ops.test/queue/classic');
  assert.equal(defaultArtifact({ QUEUE_DOMAIN: 'q.test', OPS_DOMAIN: 'ops.test' }), 'https://q.test/queue/classic');
  assert.equal(defaultArtifact({ QUEUE_DOMAIN: 'bad host;x' }), DEFAULT_ARTIFACT);
  assert.equal(DEFAULT_ARTIFACT, 'https://queue.hrhelper.space/queue/classic');
});

test('the old address left in config.json switches to the short one', () => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ artifactUrl: LEGACY_ARTIFACT, owners: [1] }));
  const prev = process.env.QUEUE_DOMAIN;
  delete process.env.QUEUE_DOMAIN;
  delete process.env.OQB_QUEUE_URL;
  try {
    const store = new Store();
    assert.equal(store.config.artifactUrl, 'https://queue.hrhelper.space/queue/classic');
  } finally {
    if (prev === undefined) delete process.env.QUEUE_DOMAIN;
    else process.env.QUEUE_DOMAIN = prev;
  }
});

test('an explicit OQB_QUEUE_URL still wins', () => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ artifactUrl: LEGACY_ARTIFACT, owners: [1] }));
  process.env.OQB_QUEUE_URL = 'https://explicit.test/queue';
  try {
    const store = new Store();
    assert.equal(store.config.artifactUrl, 'https://explicit.test/queue');
  } finally {
    delete process.env.OQB_QUEUE_URL;
  }
});

test('a config still pointing at the Pult page switches to the full queue page', () => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ artifactUrl: 'https://queue.hrhelper.space/queue', owners: [1] }));
  delete process.env.OQB_QUEUE_URL;
  try {
    const store = new Store();
    assert.equal(store.config.artifactUrl, 'https://queue.hrhelper.space/queue/classic');
  } finally {
    delete process.env.OQB_QUEUE_URL;
  }
});

test('classicArtifact adds /classic only to the bare /queue path', () => {
  assert.equal(classicArtifact('https://queue.test/queue'), 'https://queue.test/queue/classic');
  assert.equal(classicArtifact('https://queue.test/queue/'), 'https://queue.test/queue/classic');
  assert.equal(classicArtifact('https://queue.test/queue/classic'), 'https://queue.test/queue/classic');
  assert.equal(classicArtifact('https://queue.test/queue?x=1'), 'https://queue.test/queue/classic?x=1');
  assert.equal(classicArtifact('not-a-url'), 'not-a-url');
});
