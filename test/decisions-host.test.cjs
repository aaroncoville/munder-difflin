'use strict';

// The decisions service is off by default, and inert without its own bot token in the keychain.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const H = loadTs('src/main/decisionsHost.ts');

function hiveLedger(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-decisions-host-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ id: 'c1', title: 'T', humanQA: [{ q: 'Ship it?', askedAt: 'x' }] }] }));
  return file;
}

function host(t, settings, token = 'xoxb-fake', ledgerPath = hiveLedger(t)) {
  const calls = { token: 0, slack: 0, posts: 0 };
  const h = new H.DecisionsHost({
    settings: () => settings,
    ledgerPath: () => ledgerPath,
    readToken: async () => { calls.token++; return token; },
    makeSlack: () => {
      calls.slack++;
      return { whoami: async () => ({ ok: true, botId: 'B1' }), post: async () => { calls.posts++; return { ok: true, ts: '1.1' }; }, reply: async () => ({ ok: true }), replies: async () => ({ ok: true, messages: [] }) };
    },
    intervalMs: 60_000,
  });
  t.after(() => h.stop());
  return { h, calls };
}

test('off (the default, an unset setting), or on without a channel and a user id: no token is read and nothing is posted', async (t) => {
  for (const settings of [{}, { decisionsEnabled: false, decisionsSlackChannel: 'C', decisionsSlackUserId: 'U' }, { decisionsEnabled: true, decisionsSlackChannel: 'C' }, { decisionsEnabled: true, decisionsSlackUserId: ' ' }]) {
    const { h, calls } = host(t, settings);
    assert.match(await h.start(), /^(off|incomplete)$/);
    await h.tick();
    assert.deepEqual(calls, { token: 0, slack: 0, posts: 0 }, JSON.stringify(settings));
  }
});

test('on, with no token in the keychain: inert', async (t) => {
  const { h, calls } = host(t, { decisionsEnabled: true, decisionsSlackChannel: 'C', decisionsSlackUserId: 'U' }, null);
  assert.equal(await h.start(), 'no-token');
  await h.tick();
  assert.deepEqual(calls, { token: 1, slack: 0, posts: 0 });
});

test('on, with a token: it runs a pass at once, and stops', async (t) => {
  const { h, calls } = host(t, { decisionsEnabled: true, decisionsSlackChannel: 'C', decisionsSlackUserId: 'U' });
  assert.equal(await h.start(), 'running');
  await h.tick();
  assert.equal(calls.posts, 1);
  h.stop();
  await h.tick();
  assert.equal(calls.posts, 1);
});

test('the token is read from the login keychain by absolute path, with no shell, and only on macOS', async () => {
  const seen = [];
  const run = async (file, args) => { seen.push([file, ...args]); return 'xoxb-from-keychain\n'; };
  assert.equal(await H.readKeychainToken(run, 'darwin'), 'xoxb-from-keychain');
  assert.deepEqual(seen, [['/usr/bin/security', 'find-generic-password', '-s', 'hush-house-decisions-slack', '-a', 'bot-token', '-w']]);
  assert.equal(await H.readKeychainToken(async () => null, 'darwin'), null);
  assert.equal(await H.readKeychainToken(async () => '  \n', 'darwin'), null);
  assert.equal(await H.readKeychainToken(run, 'linux'), null);
  assert.equal(seen.length, 1);
});
