'use strict';

// Open questions to the operator (unanswered humanQA entries) are posted to Slack and answered from a thread
// reply. A fake Slack client stands in for the Web API: no network, no token.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const D = loadTs('src/core/decisions.ts');

const AARON = 'U0OPERATOR';
const CH = 'C0DECIDE';
const Q = '**Which store should the cache use?**\n\n1. SQLite\n2. A JSON file';

function ledger(t, tasks) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-decisions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({ tasks }, null, 2));
  return file;
}
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).tasks;
const card = (extra = {}) => ({ id: 'c1', title: 'Cache store', status: 'blocked', owner: 'kept', humanQA: [{ q: Q, askedAt: '2026-11-30T10:00:00.000Z' }], ...extra });

/** A Slack workspace in memory: posts get increasing ts, and a thread's replies are whatever the test adds. */
function fakeSlack() {
  let n = 100;
  const s = {
    posts: [], answers: [], threads: new Map(), failPost: null,
    async post(channel, text) {
      if (s.failPost) return { ok: false, error: s.failPost };
      const ts = `${++n}.000100`;
      s.posts.push({ channel, text, ts });
      s.threads.set(ts, [{ ts, bot_id: 'B1', text }]);
      return { ok: true, ts };
    },
    async reply(channel, threadTs, text) { s.answers.push({ channel, threadTs, text }); return { ok: true }; },
    async replies(channel, threadTs) { return { ok: true, messages: s.threads.get(threadTs) ?? [] }; },
    say(threadTs, user, text, extra = {}) { s.threads.get(threadTs).push({ ts: `${++n}.000200`, user, text, ...extra }); },
  };
  return s;
}

const service = (file, slack, extra = {}) => new D.DecisionsService({ ledgerPath: file, channel: CH, userId: AARON, slack, now: () => new Date('2026-11-30T12:00:00.000Z'), ...extra });

test('only unanswered, undismissed questions are open', () => {
  const asks = D.openAsks([
    { id: 'a', title: 'A', humanQA: [{ q: 'done?', a: 'yes' }, { q: 'gone?', dismissedAt: 'x' }, { q: 'open?', askedAt: 't' }] },
    { id: 'b', humanQA: [{ q: '   ' }] },
    { id: 'c' },
  ]);
  assert.deepEqual(asks.map((a) => [a.cardId, a.index, a.q]), [['a', 2, 'open?']]);
});

test('each open ask is posted once, with its options numbered, and its thread is recorded on the entry', async (t) => {
  const file = ledger(t, [card(), { id: 'c2', title: 'Other', humanQA: [{ q: 'Pick one:\n- red\n- blue', askedAt: 'x' }] }]);
  const slack = fakeSlack();
  const svc = service(file, slack);
  const r = await svc.pass();
  assert.deepEqual([r.open, r.posted, r.answered, r.errors], [2, 2, 0, []]);
  assert.match(slack.posts[0].text, /\*Which store should the cache use\?\*/);
  assert.match(slack.posts[0].text, /1\. SQLite\n2\. A JSON file/);
  assert.match(slack.posts[0].text, new RegExp(`Only <@${AARON}>'s reply is taken`));
  assert.match(slack.posts[1].text, /1\. red\n2\. blue/, 'bulleted options are numbered');
  const tasks = read(file);
  assert.deepEqual(tasks[0].humanQA[0].slack, { channel: CH, ts: slack.posts[0].ts });
  assert.equal(tasks[0].owner, 'kept', 'fields the service does not model are kept');
  await svc.pass();
  await service(file, slack).pass();
  assert.equal(slack.posts.length, 2, 'not posted again, by the same service or a restarted one');
});

test("a reply from anyone but the operator, or from a bot, is not an answer; the operator's number picks that option", async (t) => {
  const file = ledger(t, [card()]);
  const slack = fakeSlack();
  const told = [];
  const svc = service(file, slack, { onAnswered: (ask, a) => told.push([ask.cardId, a]) });
  await svc.pass();
  const ts = slack.posts[0].ts;
  slack.say(ts, 'U0SOMEONE', '1');
  slack.say(ts, AARON, '1', { bot_id: 'B9' });
  assert.equal((await svc.pass()).answered, 0);
  assert.equal(read(file)[0].humanQA[0].a, undefined);
  slack.say(ts, AARON, '2');
  assert.equal((await svc.pass()).answered, 1);
  const entry = read(file)[0].humanQA[0];
  assert.deepEqual([entry.a, entry.answeredAt, entry.answeredVia], ['2. A JSON file', '2026-11-30T12:00:00.000Z', 'slack']);
  assert.deepEqual(told, [['c1', '2. A JSON file']]);
  assert.deepEqual(slack.answers.map((r) => [r.threadTs, r.text]), [[ts, 'Recorded: 2. A JSON file']]);
  await svc.pass();
  assert.equal(slack.answers.length, 1, 'an answered ask is no longer watched');
});

test('free text is recorded as written; a number with no such option is refused once, and a later reply is taken', async (t) => {
  const file = ledger(t, [card()]);
  const slack = fakeSlack();
  const svc = service(file, slack);
  await svc.pass();
  const ts = slack.posts[0].ts;
  slack.say(ts, AARON, '7');
  await svc.pass();
  await svc.pass();
  assert.deepEqual(slack.answers.map((r) => r.text), ['There is no option 7. Reply with a number from 1 to 2, or with your own answer.']);
  slack.say(ts, AARON, 'Neither: keep it in memory');
  await svc.pass();
  assert.equal(read(file)[0].humanQA[0].a, 'Neither: keep it in memory');
});

test('an ask answered on the board while a Slack reply is handled keeps that answer, and the reply is told so', async (t) => {
  const file = ledger(t, [card()]);
  const slack = fakeSlack();
  const svc = service(file, slack);
  await svc.pass();
  const ts = slack.posts[0].ts;
  slack.say(ts, AARON, '2');
  // The service has read the ask as open; the board answers it before the service writes.
  const fetch = slack.replies;
  slack.replies = async (...a) => {
    const tasks = read(file);
    tasks[0].humanQA[0] = { ...tasks[0].humanQA[0], a: 'SQLite, from the board' };
    fs.writeFileSync(file, JSON.stringify({ tasks }));
    return fetch(...a);
  };
  assert.equal((await svc.pass()).answered, 0);
  assert.equal(read(file)[0].humanQA[0].a, 'SQLite, from the board');
  assert.equal(read(file)[0].humanQA[0].answeredVia, undefined);
  assert.deepEqual(slack.answers.map((r) => r.text), ['This was already answered, so your reply was not recorded. The answer is: SQLite, from the board']);
});

test('a dismissed or removed ask is not written to', (t) => {
  const file = ledger(t, [card()]);
  const ask = D.openAsks(read(file))[0];
  const tasks = read(file);
  tasks[0].humanQA[0].dismissedAt = 'x';
  fs.writeFileSync(file, JSON.stringify({ tasks }));
  assert.equal(D.recordAnswer(file, ask, 'y', new Date()).outcome, 'already-answered');
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ ...card(), humanQA: [{ q: 'a different question', askedAt: 'z' }] }] }));
  assert.equal(D.recordAnswer(file, ask, 'y', new Date()).outcome, 'gone');
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ ...card(), humanQA: [{ q: 'a different question', askedAt: ask.askedAt }] }] }));
  assert.equal(D.recordAnswer(file, ask, 'y', new Date()).outcome, 'gone', 'same time, other question');
  assert.equal(read(file)[0].humanQA[0].a, undefined);
});

test('a post whose thread could not be written to the ledger is not posted again; the thread is written on the next pass', async (t) => {
  const file = ledger(t, [card()]);
  const slack = fakeSlack();
  let refuse = true;
  const svc = service(file, slack, { ledger: { link: (a, b) => { if (refuse) throw Object.assign(new Error('refused'), { code: 'EPERM' }); fs.linkSync(a, b); } } });
  const first = await svc.pass();
  assert.equal(first.posted, 1);
  assert.equal(first.errors.length, 1);
  assert.equal(read(file)[0].humanQA[0].slack, undefined);
  refuse = false;
  await svc.pass();
  assert.equal(slack.posts.length, 1);
  assert.deepEqual(read(file)[0].humanQA[0].slack, { channel: CH, ts: slack.posts[0].ts });
});

test('a thread already recorded on an entry is never replaced', (t) => {
  const file = ledger(t, [card()]);
  const ask = D.openAsks(read(file))[0];
  assert.equal(D.recordThread(file, ask, { channel: CH, ts: '1.1' }), true);
  assert.equal(D.recordThread(file, ask, { channel: CH, ts: '2.2' }), false);
  assert.deepEqual(read(file)[0].humanQA[0].slack, { channel: CH, ts: '1.1' });
});

test('a failed post is reported and retried on the next pass; nothing is written', async (t) => {
  const file = ledger(t, [card()]);
  const slack = fakeSlack();
  slack.failPost = 'not_in_channel';
  const svc = service(file, slack);
  assert.deepEqual((await svc.pass()).errors, ['post c1: not_in_channel']);
  assert.equal(read(file)[0].humanQA[0].slack, undefined);
  slack.failPost = null;
  assert.equal((await svc.pass()).posted, 1);
});

test('the terminal banner lists each waiting decision on one line, and is empty when none waits', () => {
  assert.equal(D.decisionsBanner([]), '');
  const banner = D.decisionsBanner(D.openAsks([card(), { id: 'c2', title: 'T2', humanQA: [{ q: 'Ship it?', slack: { channel: CH, ts: '1.2' } }] }]));
  assert.equal(banner, '2 decisions waiting for you:\n  [c1] Cache store: Which store should the cache use?\n  [c2] T2: Ship it? (in Slack)\n');
});

test('hive tasks open prints the banner from the ledger', (t) => {
  const file = ledger(t, [card()]);
  const { runHiveCli } = loadTs('src/core/hiveCli.ts');
  let out = '';
  const code = runHiveCli(['--hive', path.dirname(file), 'tasks', 'open'], {}, { stdout: (s) => { out += s; }, stderr: () => {} });
  assert.equal(code, 0);
  assert.equal(out, '1 decision waiting for you:\n  [c1] Cache store: Which store should the cache use?\n');
});

test('a thread recorded on any entry, answered or not, is a decision thread', (t) => {
  const file = ledger(t, [{ ...card(), humanQA: [{ q: 'x', a: 'y', slack: { channel: CH, ts: '5.5' } }] }]);
  assert.equal(D.isDecisionThread(file, CH, '5.5'), true);
  assert.equal(D.isDecisionThread(file, CH, '5.6'), false);
  assert.equal(D.isDecisionThread(file, 'C0OTHER', '5.5'), false);
  assert.equal(D.isDecisionThread(path.join(path.dirname(file), 'none.json'), CH, '5.5'), false);
});

test('two processes answering the same asks at once: each ask gets exactly one answer, and no other write is lost', { timeout: 120_000 }, async (t) => {
  const N = 40;
  const file = ledger(t, [
    { id: 'c1', title: 'many', humanQA: Array.from({ length: N }, (_, i) => ({ q: `q${i}`, askedAt: `t${i}` })) },
    { id: 'tally', n: 0 },
  ]);
  const startAt = Date.now() + 400;
  // The service writes through recordAnswer; the other writer is the board: it answers an open ask through the
  // same ledger lock, in the opposite order, and bumps a counter on another card each time.
  const script = `
    const loadTs = require(${JSON.stringify(path.join(__dirname, 'load-ts.cjs'))});
    const D = loadTs('src/core/decisions.ts');
    const { updateTaskLedgerFile } = loadTs('src/core/taskLedgerFile.ts');
    const [file, who, n, startAt] = process.argv.slice(1);
    const asks = D.openAsks(JSON.parse(require('fs').readFileSync(file, 'utf8')).tasks);
    while (Date.now() < Number(startAt)) {}
    let won = 0;
    if (who === 'service') {
      for (const ask of asks) if (D.recordAnswer(file, ask, 'slack', new Date(), { waitMs: 30000 }).outcome === 'recorded') won++;
    } else {
      for (const ask of asks.reverse()) updateTaskLedgerFile(file, (cards) => cards.map((c) => {
        if (c.id === 'tally') return { ...c, n: c.n + 1 };
        if (c.id !== 'c1' || c.humanQA[ask.index].a) return c;
        const list = c.humanQA.slice();
        list[ask.index] = { ...list[ask.index], a: 'board' };
        if (c.humanQA[ask.index].a === undefined) won++;
        return { ...c, humanQA: list };
      }), { waitMs: 30000 });
    }
    process.stdout.write(String(won));`;
  const run = (who) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script, file, who, String(N), String(startAt)], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code) => (code === 0 ? resolve(Number(out)) : reject(new Error(`${who} exited ${code}: ${err}`))));
  });
  const [serviceWon] = await Promise.all([run('service'), run('board')]);
  const [c1, tally] = read(file);
  const answers = c1.humanQA.map((e) => e.a);
  assert.equal(answers.filter((a) => a === 'slack' || a === 'board').length, N, 'every ask has one answer');
  assert.equal(answers.filter((a) => a === 'slack').length, serviceWon, 'the service reports exactly the answers it wrote');
  assert.equal(c1.humanQA.filter((e) => e.answeredVia === 'slack').length, serviceWon);
  assert.equal(tally.n, N, 'none of the other writer\'s updates was lost');
});

test('the Slack Web API client sends the bot token and the thread, and a call that never answers ends as a timeout', async () => {
  const { EventEmitter } = require('node:events');
  const sent = [];
  const fakeRequest = (reply) => (opts, cb) => {
    const req = new EventEmitter();
    let body = '';
    req.write = (b) => { body += b; };
    req.destroy = () => {};
    req.end = () => {
      sent.push({ opts, body });
      if (reply === null) { setImmediate(() => req.emit('timeout')); return; }
      const res = new EventEmitter();
      res.setEncoding = () => {};
      res.statusCode = 200;
      cb(res);
      res.emit('data', JSON.stringify(reply));
      res.emit('end');
    };
    return req;
  };
  const api = D.slackWebApi('xoxb-test', 50, fakeRequest({ ok: true, ts: '9.9', messages: [{ ts: '9.9' }, { ts: '9.10', user: AARON, text: '1' }, 'junk'] }));
  assert.deepEqual(await api.post(CH, 'hi'), { ok: true, ts: '9.9' });
  assert.deepEqual(await api.reply(CH, '9.9', 'r'), { ok: true });
  assert.deepEqual(await api.replies(CH, '9.9'), { ok: true, messages: [{ ts: '9.9' }, { ts: '9.10', user: AARON, text: '1' }] });
  assert.equal(sent[0].opts.headers.authorization, 'Bearer xoxb-test');
  assert.equal(sent[0].opts.path, '/api/chat.postMessage');
  assert.equal(JSON.parse(sent[1].body).thread_ts, '9.9');
  assert.equal(sent[2].opts.path, `/api/conversations.replies?channel=${CH}&ts=9.9&limit=200`);
  assert.deepEqual(await D.slackWebApi('x', 50, fakeRequest(null)).post(CH, 'hi'), { ok: false, error: 'timeout' });
  assert.deepEqual(await D.slackWebApi('x', 50, fakeRequest({ ok: false, error: 'invalid_auth' })).post(CH, 'hi'), { ok: false, error: 'invalid_auth' });
});
