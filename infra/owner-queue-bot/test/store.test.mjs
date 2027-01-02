// Queued address of the bot: short queue.hrhelper.space by default, OPS_DOMAIN when QUEUE_DOMAIN is empty (Q-3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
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

test('pairing: one-time code binds the owner once and is burnt', () => {
  rmSync(join(home, 'pairing-code'), { force: true });
  writeFileSync(join(home, 'config.json'), JSON.stringify({ owners: [] }));
  const store = new Store();
  const code = store.pairingCode();
  assert.match(code, /^\d{6}$/);
  assert.equal(store.pairingCode(), code, 'до привязки выдаётся тот же код');
  assert.equal(store.pair(42, code === '000000' ? '111111' : '000000'), false, 'чужой код не привязывает владельца');
  assert.equal(store.isOwner(42), false);
  assert.equal(store.pair(42, ` ${code} `), true, 'код из файла привязывает владельца');
  assert.equal(store.isOwner(42), true);
  assert.equal(store.pairingCode(), null, 'после привязки код больше не выдаётся');
  assert.equal(existsSync(join(home, 'pairing-code')), false, 'код сгорел');
  const saved = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  assert.deepEqual(saved.owners, [42]);
  store.resetPairing();
  assert.equal(existsSync(join(home, 'pairing-code')), false, 'resetPairing не падает без файла');
  store.config.owners = [];
  assert.equal(store.pair(7, code), false, 'старый сгоревший код не привязывает после resetPairing');
  const fresh = store.pairingCode();
  assert.match(fresh, /^\d{6}$/, 'resetPairing выдаёт новый код');
  assert.notEqual(fresh, code, 'новый код отличается от сгоревшего');
  assert.equal(store.pair(7, fresh), true, 'новый код привязывает владельца');
});

test('saveConfig не пишет на диск токены, пришедшие из окружения', () => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ owners: [1] }));
  const prevToken = process.env.OQB_TOKEN;
  const prevQueueToken = process.env.OQB_QUEUE_TOKEN;
  process.env.OQB_TOKEN = 'env-token';
  process.env.OQB_QUEUE_TOKEN = 'env-queue-token';
  try {
    const store = new Store();
    assert.equal(store.config.token, 'env-token');
    assert.equal(store.config.queueToken, 'env-queue-token');
    store.config.artifactUrl = 'https://q.test/queue/classic';
    store.saveConfig();
    const onDisk = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    assert.equal(onDisk.token, undefined);
    assert.equal(onDisk.queueToken, undefined);
    assert.equal(onDisk.artifactUrl, 'https://q.test/queue/classic');
  } finally {
    if (prevToken === undefined) delete process.env.OQB_TOKEN;
    else process.env.OQB_TOKEN = prevToken;
    if (prevQueueToken === undefined) delete process.env.OQB_QUEUE_TOKEN;
    else process.env.OQB_QUEUE_TOKEN = prevQueueToken;
  }
});
