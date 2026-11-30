'use strict';

// The decisions service is off by default, and inert without its own bot token in the keychain.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const H = loadTs('src/main/decisionsHost.ts');
const S = loadTs('src/core/decisionsState.ts');

function hiveLedger(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-decisions-host-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ id: 'c1', title: 'T', humanQA: [{ q: 'Ship it?', askedAt: 'x' }] }] }));
  // The service's record, with the card opted in, so its undated ask is posted.
  fs.writeFileSync(S.decisionsStatePath(dir, dir), JSON.stringify({ version: 1, hive: S.hiveIdentity(dir), since: '2000-01-01T00:00:00.000Z', threads: {}, handled: [], optIn: ['c1'] }));
  return file;
}

function host(t, settings, token = 'xoxb-fake', ledgerPath = hiveLedger(t)) {
  const calls = { token: 0, slack: 0, posts: 0 };
  const h = new H.DecisionsHost({
    settings: () => settings,
    ledgerPath: () => ledgerPath,
    dataDir: () => path.dirname(ledgerPath),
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

test('a ledger lock held by another process holds a pass up for a quarter of a second, not the default five', { timeout: 30_000 }, async (t) => {
  const { spawn } = require('node:child_process');
  const file = hiveLedger(t);
  // Another process takes the ledger lock and keeps it for 4 s.
  const holder = spawn(process.execPath, ['-e', `
    const { updateTaskLedgerFile } = require(${JSON.stringify(path.join(__dirname, 'load-ts.cjs'))})('src/core/taskLedgerFile.ts');
    updateTaskLedgerFile(process.argv[1], () => { process.stdout.write('held'); const end = Date.now() + 4000; while (Date.now() < end) {} return null; });
  `, file], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => holder.kill());
  await new Promise((resolve) => holder.stdout.once('data', resolve));
  const { h, calls } = host(t, { decisionsEnabled: true, decisionsSlackChannel: 'C', decisionsSlackUserId: 'U' }, 'xoxb-fake', file);
  const started = Date.now();
  await h.start();
  // start() begins the first pass; wait for it to finish.
  while (h.running) await new Promise((resolve) => setTimeout(resolve, 10));
  const took = Date.now() - started;
  assert.equal(calls.posts, 1, 'the ask was posted; recording its thread waited for the lock');
  assert.ok(took < 2_000, `the pass waited ${took} ms for the lock`);
});

test('with the service off, the listener skips no thread', async (t) => {
  const { h } = host(t, {});
  await h.start();
  assert.equal(h.skipsThread('C', '1.1'), false);
});

// ---- stop() waits for a pass in flight, within a bound ----

/** A host whose Slack post waits on a latch the test opens. */
function latched(t, stopBoundMs) {
  const ledger = hiveLedger(t);
  let open;
  const latch = new Promise((r) => { open = r; });
  const calls = { posts: 0, finished: 0 };
  const h = new H.DecisionsHost({
    settings: () => ({ decisionsEnabled: true, decisionsSlackChannel: 'C', decisionsSlackUserId: 'U' }),
    ledgerPath: () => ledger,
    dataDir: () => path.dirname(ledger),
    readToken: async () => 'xoxb-fake',
    makeSlack: () => ({
      whoami: async () => ({ ok: true, botId: 'B1' }),
      post: async () => { calls.posts++; await latch; calls.finished++; return { ok: true, ts: '1.1' }; },
      reply: async () => ({ ok: true }),
      replies: async () => ({ ok: true, messages: [] }),
    }),
    intervalMs: 60_000,
    stopBoundMs,
  });
  t.after(() => { open(); return h.stop(); });
  return { h, calls, open };
}

const until = async (cond) => { const end = Date.now() + 5000; while (!cond()) { assert.ok(Date.now() < end, 'timed out'); await new Promise((r) => setTimeout(r, 5)); } };

test('stop() resolves only once the pass in flight has finished, and no pass starts after it', async (t) => {
  const { h, calls, open } = latched(t, 5_000);
  await h.start();
  await until(() => calls.posts === 1);
  let stopped = null;
  const stopping = h.stop().then((v) => { stopped = v; });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(stopped, null, 'still waiting for the post in flight');
  open();
  await stopping;
  assert.deepEqual([stopped, calls.finished, h.running], [true, 1, false]);
  await h.tick();
  assert.equal(calls.posts, 1, 'no pass after stop');
});

test('stop() gives up after its bound and says so', async (t) => {
  const { h, calls } = latched(t, 50);
  await h.start();
  await until(() => calls.posts === 1);
  assert.equal(await h.stop(), false);
  assert.equal(h.running, true);
});

test('stop() with nothing running resolves at once', async (t) => {
  const { h } = host(t, {});
  assert.equal(await h.stop(), true);
});

// ---- stop() also cancels a start() that is still on its way ----

/** A host whose keychain read and Slack post each wait on a latch the test opens. */
function gated(t, stopBoundMs) {
  const ledger = hiveLedger(t);
  const latch = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
  const token = latch();
  const post = latch();
  const calls = { token: 0, slack: 0, posts: 0, finished: 0 };
  const states = [];
  const h = new H.DecisionsHost({
    settings: () => ({ decisionsEnabled: true, decisionsSlackChannel: 'C', decisionsSlackUserId: 'U' }),
    ledgerPath: () => ledger,
    dataDir: () => path.dirname(ledger),
    readToken: async () => { calls.token++; await token.p; return 'xoxb-fake'; },
    makeSlack: () => {
      calls.slack++;
      return {
        whoami: async () => ({ ok: true, botId: 'B1' }),
        post: async () => { calls.posts++; await post.p; calls.finished++; return { ok: true, ts: '1.1' }; },
        reply: async () => ({ ok: true }),
        replies: async () => ({ ok: true, messages: [] }),
      };
    },
    log: (e) => { if (e.event === 'host') states.push(e.state); },
    intervalMs: 60_000,
    stopBoundMs,
  });
  t.after(() => { token.open(); post.open(); return h.stop(); });
  return { h, calls, states, openToken: token.open, openPost: post.open };
}

test('a stop() while start() reads the token cancels the start: no service, no pass', async (t) => {
  const { h, calls, openToken } = gated(t, 5_000);
  const starting = h.start();
  await until(() => calls.token === 1);
  assert.equal(await h.stop(), true);
  openToken();
  assert.equal(await starting, 'stopped');
  await h.tick();
  assert.deepEqual([calls.slack, calls.posts, h.running], [0, 0, false]);
});

test('a stop() while start() waits for the previous pass cancels the start: no pass after the stop', async (t) => {
  const { h, calls, openToken, openPost } = gated(t, 5_000);
  openToken();
  await h.start();
  await until(() => calls.posts === 1);
  const starting = h.start();
  const stopping = h.stop();
  openPost();
  assert.equal(await stopping, true);
  assert.equal(await starting, 'stopped');
  await h.tick();
  assert.deepEqual([calls.slack, calls.posts, h.running], [1, 1, false]);
});

test('a start() that finds a pass still running past the bound says busy, then starts once that pass ends', async (t) => {
  const { h, calls, states, openToken, openPost } = gated(t, 50);
  openToken();
  await h.start();
  await until(() => calls.posts === 1);
  const starting = h.start();
  await until(() => states.includes('busy'));
  assert.equal(calls.slack, 1, 'no new service while the old pass runs');
  openPost();
  assert.equal(await starting, 'running');
  assert.equal(calls.slack, 2);
});

test('a stop() while start() waits on a busy pass cancels it', async (t) => {
  const { h, calls, states, openToken, openPost } = gated(t, 50);
  openToken();
  await h.start();
  await until(() => calls.posts === 1);
  const starting = h.start();
  await until(() => states.includes('busy'));
  const stopping = h.stop(5_000);
  openPost();
  assert.equal(await stopping, true);
  assert.equal(await starting, 'stopped');
  assert.equal(calls.slack, 1);
});

// ---- while stop() drains a pass, the listener still leaves decision threads alone ----

/**
 * A running host whose first pass has posted an ask in thread C:1.1, and whose next pass is held in its Slack
 * replies call; and the app's real Slack listener, asking the host which threads to skip.
 */
async function drainingHost(t, stopBoundMs) {
  const { createHmac } = require('node:crypto');
  const { SlackWebhookServer } = loadTs('src/main/slack.ts');
  const SECRET = 'test-signing-secret';
  const ledger = hiveLedger(t);
  let hold = null;
  let release = () => {};
  let held = 0;
  const h = new H.DecisionsHost({
    settings: () => ({ decisionsEnabled: true, decisionsSlackChannel: 'C', decisionsSlackUserId: 'U' }),
    ledgerPath: () => ledger,
    dataDir: () => path.dirname(ledger),
    readToken: async () => 'xoxb-fake',
    makeSlack: () => ({
      whoami: async () => ({ ok: true, botId: 'B1' }),
      post: async () => ({ ok: true, ts: '1.1' }),
      reply: async () => ({ ok: true }),
      replies: async () => { if (hold) { held++; await hold; } return { ok: true, messages: [] }; },
    }),
    intervalMs: 60_000,
    stopBoundMs,
  });
  t.after(() => { release(); return h.stop(); });
  const got = [];
  const server = new SlackWebhookServer({ port: 0, signingSecret: SECRET, onMessage: (m) => { got.push(m.thread_ts); }, skipThread: (c, ts) => h.skipsThread(c, ts) });
  const deliverMention = () => {
    const body = JSON.stringify({ type: 'event_callback', authorizations: [{ user_id: 'UBOT' }], event: { type: 'app_mention', channel: 'C', ts: '1.2', thread_ts: '1.1', text: '<@UBOT> 2', user: 'U' } });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `v0=${createHmac('sha256', SECRET).update(`v0:${ts}:${body}`).digest('hex')}`;
    server.handleBody({ headers: { 'x-slack-signature': sig, 'x-slack-request-timestamp': ts } }, { writeHead: () => {}, end: () => {} }, body);
  };
  await h.start();
  await until(() => !h.running);
  assert.equal(h.skipsThread('C', '1.1'), true, 'the first pass posted the ask in thread 1.1');
  hold = new Promise((r) => { release = r; });
  void h.tick();
  await until(() => held === 1);
  return { h, got, deliverMention, release: () => release() };
}

test('a signed mention in a decision thread that arrives while stop() drains a pass is still skipped', async (t) => {
  const { h, got, deliverMention, release } = await drainingHost(t, 5_000);
  const stopping = h.stop();
  deliverMention();
  assert.deepEqual(got, [], 'skipped while the pass drains');
  release();
  assert.equal(await stopping, true);
  assert.equal(h.skipsThread('C', '1.1'), false, 'the service is off once the stop has finished');
});

test('when stop() gives up at its bound, it stops skipping threads', async (t) => {
  const { h } = await drainingHost(t, 50);
  assert.equal(await h.stop(), false);
  assert.equal(h.running, true);
  assert.equal(h.skipsThread('C', '1.1'), false);
});
