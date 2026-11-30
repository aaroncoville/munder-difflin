'use strict';

// `hive decisions preview` says what the decisions service would post, before it is switched on, without posting,
// writing or reading any Slack thread. --check-token asks Slack (auth.test, faked here) which bot the token is.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const C = loadTs('src/core/decisionsCli.ts');
const S = loadTs('src/core/decisionsState.ts');

function hive(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-decisions-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const asks = Array.from({ length: 7 }, (_, i) => ({ id: `new${i}`, title: 'N', humanQA: [{ q: `Q${i}?`, askedAt: '2026-11-30T12:00:00.000Z' }] }));
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify({ tasks: [
    { id: 'old', title: 'Old', humanQA: [{ q: 'Old?', askedAt: '2026-01-01T00:00:00.000Z' }] },
    { id: 'posted', title: 'P', humanQA: [{ q: 'P?', askedAt: '2026-11-30T12:00:00.000Z', slack: { channel: 'C', ts: '1.1' } }] },
    ...asks,
  ] }));
  return { dir, state: path.join(dir, 'state.json') };
}

async function run(argv, deps = {}) {
  let out = '';
  let err = '';
  const code = await C.runDecisionsCli(argv, {}, { stdout: (s) => { out += s; }, stderr: (s) => { err += s; } }, deps);
  return { code, out, err };
}

test('with a record, it prints the cut-off, what the next pass posts, and what waits; it writes nothing', async (t) => {
  const { dir, state } = hive(t);
  fs.writeFileSync(state, JSON.stringify({ version: 1, hive: S.hiveIdentity(dir), since: '2026-11-30T00:00:00.000Z', threads: {}, handled: [] }));
  const before = fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8');
  const r = await run(['--hive', dir, 'decisions', 'preview', '--state', state]);
  assert.equal(r.code, 0);
  assert.equal(r.out, [
    `cut-off: 2026-11-30T00:00:00.000Z (from ${state})`,
    'open asks: 9; already posted: 1; asked before the cut-off, never posted: 1; on a card id another card shares, never posted: 0',
    'the next pass would post 5 (at most 5 a pass): new0, new1, new2, new3, new4',
    'left for later passes: 2',
    '',
  ].join('\n'));
  assert.equal(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'), before);
});

test('before the service has ever run, it says so and creates no record', async (t) => {
  const { dir, state } = hive(t);
  // A hive where nothing was ever posted: no entry names a thread.
  const ledgerFile = path.join(dir, 'tasks.json');
  fs.writeFileSync(ledgerFile, JSON.stringify({ tasks: JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).tasks.filter((c) => c.id !== 'posted') }));
  const r = await run(['--hive', dir, 'decisions', 'preview', '--state', state], { now: () => new Date('2026-12-01T00:00:00.000Z') });
  assert.match(r.out, /^cut-off: none yet \(the service has not run\)/);
  assert.match(r.out, /the next pass would post 0 /);
  assert.match(r.out, /asked before the cut-off, never posted: 8;/);
  assert.equal(fs.existsSync(state), false);
});

test('--check-token prints the bot the keychain token belongs to, and fails without one', async (t) => {
  const { dir, state } = hive(t);
  const tokens = [];
  const ok = await run(['--hive', dir, 'decisions', 'preview', '--state', state, '--check-token'], {
    readToken: async () => 'xoxb-secret', makeSlack: (tok) => { tokens.push(tok); return { whoami: async () => ({ ok: true, botId: 'B42' }) }; },
  });
  assert.equal(ok.code, 0);
  assert.match(ok.out, /token: bot B42 \(auth.test ok\)\n$/);
  assert.doesNotMatch(ok.out + ok.err, /xoxb-secret/, 'the token is never printed');
  assert.deepEqual(tokens, ['xoxb-secret']);
  const none = await run(['--hive', dir, 'decisions', 'preview', '--state', state, '--check-token'], { readToken: async () => null });
  assert.deepEqual([none.code, /token: none in the keychain/.test(none.out)], [1, true]);
  const bad = await run(['--hive', dir, 'decisions', 'preview', '--state', state, '--check-token'], {
    readToken: async () => 'x', makeSlack: () => ({ whoami: async () => ({ ok: false, error: 'invalid_auth' }) }),
  });
  assert.deepEqual([bad.code, /auth.test failed: invalid_auth/.test(bad.out)], [1, true]);
});

test('usage errors, an unreadable record, and which command lines are decisions commands', async (t) => {
  const { dir, state } = hive(t);
  assert.equal((await run(['decisions', 'preview'])).code, 2, 'no hive');
  assert.equal((await run(['--hive', dir, 'decisions', 'post'])).code, 2);
  assert.equal((await run(['--hive', dir, 'decisions', 'preview', '--yes'])).code, 2);
  for (const bad of ['nope', '{"version":1,"since":"later"}', '{"version":1,"since":"2026-11-30T00:00:00.000Z","threads":{"C:1":{"cardId":"c"}},"handled":[]}']) {
    fs.writeFileSync(state, bad);
    const r = await run(['--hive', dir, 'decisions', 'preview', '--state', state]);
    assert.deepEqual([r.code, /cannot be read/.test(r.err)], [1, true], bad);
  }
  assert.equal(C.isDecisionsCommand(['decisions', 'preview']), true);
  assert.equal(C.isDecisionsCommand(['--hive', '/h', 'decisions']), true);
  assert.equal(C.isDecisionsCommand(['--hive', 'decisions', 'tasks', 'open']), false);
  assert.equal(C.isDecisionsCommand(['tasks', 'open']), false);
});

test('asks on a shared card id are left out and counted, and a lost record is said so', async (t) => {
  const { dir, state } = hive(t);
  const ledgerFile = path.join(dir, 'tasks.json');
  const tasks = JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).tasks;
  tasks.push({ ...tasks[2], title: 'Twin' });
  fs.writeFileSync(ledgerFile, JSON.stringify({ tasks }));
  fs.writeFileSync(state, JSON.stringify({ version: 1, hive: S.hiveIdentity(dir), since: '2026-11-30T00:00:00.000Z', threads: {}, handled: [] }));
  const r = await run(['--hive', dir, 'decisions', 'preview', '--state', state]);
  assert.match(r.out, /on a card id another card shares, never posted: 2\n/);
  assert.match(r.out, /would post 5 \(at most 5 a pass\): new1, new2, new3, new4, new5\n/);
  fs.rmSync(state);
  const lost = await run(['--hive', dir, 'decisions', 'preview', '--state', state]);
  assert.match(lost.out, /^cut-off: none, and the record is missing although this hive was posted to before/);
  assert.match(lost.out, /the next pass would post 0 /);
  assert.equal(fs.existsSync(state), false);
});

test('post opts a card in, in the record only, and says what the next pass would post for it; unpost opts it out', async (t) => {
  const { dir, state } = hive(t);
  const ledgerFile = path.join(dir, 'tasks.json');
  const before = fs.readFileSync(ledgerFile, 'utf8');
  const rec = { version: 1, hive: S.hiveIdentity(dir), since: '2026-11-30T06:00:00.000Z', threads: { 'C:1.1': { cardId: 'posted', index: 0, q: 'P?', channel: 'C', ts: '1.1' } }, handled: ['9.9'] };
  fs.writeFileSync(state, JSON.stringify(rec));
  const on = await run(['--hive', dir, 'decisions', 'post', 'old', '--state', state]);
  assert.deepEqual([on.code, on.out], [0, 'old opted in; the next pass would post 1 of its asks\n']);
  const after = JSON.parse(fs.readFileSync(state, 'utf8'));
  assert.deepEqual(after, { ...rec, optIn: ['old'] }, 'only the opt-in changes');
  assert.equal(fs.readFileSync(ledgerFile, 'utf8'), before, 'the card is not written');
  assert.equal((await run(['--hive', dir, 'decisions', 'post', 'old', '--state', state])).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(state, 'utf8')).optIn, ['old'], 'posting twice keeps one entry');
  const off = await run(['--hive', dir, 'decisions', 'unpost', 'old', '--state', state]);
  assert.deepEqual([off.code, off.out, JSON.parse(fs.readFileSync(state, 'utf8')).optIn], [0, 'old opted out\n', []]);
});

test('post refuses a card id that is on no card or on two, and works only once the service has a record', async (t) => {
  const { dir, state } = hive(t);
  const ledgerFile = path.join(dir, 'tasks.json');
  const none = await run(['--hive', dir, 'decisions', 'post', 'old', '--state', state]);
  assert.deepEqual([none.code, /has no record/.test(none.err), fs.existsSync(state)], [1, true, false]);
  fs.writeFileSync(state, JSON.stringify({ version: 1, hive: S.hiveIdentity(dir), since: '2026-11-30T06:00:00.000Z', threads: {}, handled: [] }));
  assert.match((await run(['--hive', dir, 'decisions', 'post', 'nope', '--state', state])).err, /no card has the id nope; nothing was changed/);
  const tasks = JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).tasks;
  fs.writeFileSync(ledgerFile, JSON.stringify({ tasks: [...tasks, { ...tasks[0], title: 'Twin' }] }));
  const twin = await run(['--hive', dir, 'decisions', 'post', 'old', '--state', state]);
  assert.deepEqual([twin.code, /2 cards have the id old/.test(twin.err)], [1, true]);
  assert.equal(JSON.parse(fs.readFileSync(state, 'utf8')).optIn, undefined);
  assert.equal((await run(['--hive', dir, 'decisions', 'post', '--state', state])).code, 2, 'no card id');
  assert.equal((await run(['--hive', dir, 'decisions', 'post', 'old', '--check-token', '--state', state])).code, 2);
});

test('after a lost record, post says older asks stay unposted', async (t) => {
  const { dir, state } = hive(t);
  fs.writeFileSync(state, JSON.stringify({ version: 1, hive: S.hiveIdentity(dir), since: '2026-11-30T06:00:00.000Z', lostAt: '2026-11-30T06:00:00.000Z', threads: {}, handled: [] }));
  const r = await run(['--hive', dir, 'decisions', 'post', 'old', '--state', state]);
  assert.equal(r.out, 'old opted in; the next pass would post 0 of its asks (none asked before 2026-11-30T06:00:00.000Z: the record was lost once, so older asks are never posted)\n');
});

test('the CLI uses only this hive\'s record: another hive\'s, copied in, counts as none', async (t) => {
  const { dir, state } = hive(t);
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'md-decisions-other-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.writeFileSync(state, JSON.stringify({ version: 1, hive: S.hiveIdentity(other), since: '2026-11-30T00:00:00.000Z', threads: {}, handled: [] }));
  const r = await run(['--hive', dir, 'decisions', 'preview', '--state', state]);
  assert.doesNotMatch(r.out, /from /, 'the copied cut-off is not shown as this hive\'s');
  const post = await run(['--hive', dir, 'decisions', 'post', 'old', '--state', state]);
  assert.deepEqual([post.code, /has no record/.test(post.err)], [1, true]);
  // The default record is this hive's file in the data folder.
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'md-decisions-data-'));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  fs.writeFileSync(S.decisionsStatePath(data, dir), JSON.stringify({ version: 1, hive: S.hiveIdentity(dir), since: '2026-11-30T00:00:00.000Z', threads: {}, handled: [] }));
  const ok = await run(['--hive', dir, 'decisions', 'post', 'old'], { dataDir: () => data });
  assert.equal(ok.code, 0);
});

test('reset-lost clears a lost mark and starts a new cut-off; it changes nothing otherwise', async (t) => {
  const { dir, state } = hive(t);
  const now = () => new Date('2026-12-01T00:00:00.000Z');
  assert.equal((await run(['--hive', dir, 'decisions', 'reset-lost', '--state', state], { now })).code, 1, 'no record');
  fs.writeFileSync(state, JSON.stringify({ version: 1, hive: S.hiveIdentity(dir), since: '2026-11-30T06:00:00.000Z', lostAt: '2026-11-30T06:00:00.000Z', threads: {}, handled: [], optIn: ['old'] }));
  const r = await run(['--hive', dir, 'decisions', 'reset-lost', '--state', state], { now });
  assert.equal(r.code, 0);
  assert.match(r.out, /the lost mark is cleared; the cut-off is now 2026-12-01T00:00:00.000Z/);
  const rec = JSON.parse(fs.readFileSync(state, 'utf8'));
  assert.deepEqual([rec.lostAt, rec.since, rec.optIn], [undefined, '2026-12-01T00:00:00.000Z', ['old']]);
  const again = await run(['--hive', dir, 'decisions', 'reset-lost', '--state', state], { now });
  assert.deepEqual([again.code, again.out], [0, 'the record is not marked lost; nothing was changed\n']);
});

test('the help names the opt-in command, not a card field', () => {
  assert.doesNotMatch(C.DECISIONS_CLI_USAGE, /postToSlack/);
  assert.match(C.DECISIONS_CLI_USAGE, /opted in with post/);
});
