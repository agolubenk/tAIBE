// Queued address of the bot: short queue.hrhelper.space by default, OPS_DOMAIN when QUEUE_DOMAIN is empty (Q-3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'oqb-store-'));
process.env.OQB_HOME = home;
const { DEFAULT_ARTIFACT, LEGACY_ARTIFACT, Store, defaultArtifact } = await import('../store.mjs');

test.after(() => rmSync(home, { recursive: true, force: true }));

test('address by default: short queue.hrhelper.space, OPS_DOMAIN when QUEUE_DOMAIN is empty', () => {
  assert.equal(defaultArtifact({}), 'https://queue.hrhelper.space/queue');
  assert.equal(defaultArtifact({ QUEUE_DOMAIN: 'q.test' }), 'https://q.test/queue');
  assert.equal(defaultArtifact({ QUEUE_DOMAIN: '', OPS_DOMAIN: 'ops.test' }), 'https://ops.test/queue');
  assert.equal(defaultArtifact({ QUEUE_DOMAIN: 'q.test', OPS_DOMAIN: 'ops.test' }), 'https://q.test/queue');
  assert.equal(defaultArtifact({ QUEUE_DOMAIN: 'bad host;x' }), DEFAULT_ARTIFACT);
  assert.equal(DEFAULT_ARTIFACT, 'https://queue.hrhelper.space/queue');
});

test('the old address left in config.json switches to the short one', () => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ artifactUrl: LEGACY_ARTIFACT, owners: [1] }));
  const prev = process.env.QUEUE_DOMAIN;
  delete process.env.QUEUE_DOMAIN;
  delete process.env.OQB_QUEUE_URL;
  try {
    const store = new Store();
    assert.equal(store.config.artifactUrl, 'https://queue.hrhelper.space/queue');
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
