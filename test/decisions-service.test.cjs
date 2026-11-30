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
const S = loadTs('src/core/decisionsState.ts');
const HIVE = (file) => S.hiveIdentity(path.dirname(file));

const AARON = 'U0OPERATOR';
const CH = 'C0DECIDE';
const Q = '**Which store should the cache use?**\n\n1. SQLite\n2. A JSON file';

function ledger(t, tasks) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-decisions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({ tasks }, null, 2));
  // The service's record, switched on long ago, so the cut-off posts every ask these tests make.
  fs.writeFileSync(stateOf(file), JSON.stringify({ version: 1, hive: HIVE(file), since: OLD, threads: {}, handled: [] }));
  return file;
}
const OLD = '2000-01-01T00:00:00.000Z';
const stateOf = (file) => path.join(path.dirname(file), 'decisions-state.json');
const record = (file) => JSON.parse(fs.readFileSync(stateOf(file), 'utf8'));
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).tasks;
const card = (extra = {}) => ({ id: 'c1', title: 'Cache store', status: 'blocked', owner: 'kept', humanQA: [{ q: Q, askedAt: '2026-11-30T10:00:00.000Z' }], ...extra });

/** A Slack workspace in memory: posts get increasing ts, and a thread's replies are whatever the test adds. */
function fakeSlack() {
  let n = 100;
  const s = {
    posts: [], answers: [], threads: new Map(), failPost: null,
    async whoami() { return { ok: true, botId: 'B1' }; },
    async post(channel, text) {
      if (s.failPost) return { ok: false, error: s.failPost };
      const ts = `${++n}.000100`;
      s.posts.push({ channel, text, ts });
      s.threads.set(ts, [{ ts, bot_id: 'B1', text }]);
      return { ok: true, ts };
    },
    async reply(channel, threadTs, text) { s.answers.push({ channel, threadTs, text }); return { ok: true }; },
    fetched: 0,
    async replies(channel, threadTs) { s.fetched++; return { ok: true, messages: s.threads.get(threadTs) ?? [] }; },
    say(threadTs, user, text, extra = {}) { s.threads.get(threadTs).push({ ts: `${++n}.000200`, user, text, ...extra }); },
  };
  return s;
}

const service = (file, slack, extra = {}) => new D.DecisionsService({ ledgerPath: file, statePath: stateOf(file), channel: CH, userId: AARON, slack, now: () => new Date('2026-11-30T12:00:00.000Z'), ...extra });

test('only unanswered, undismissed questions are open', () => {
  const asks = D.openAsks([
    { id: 'a', title: 'A', humanQA: [{ q: 'done?', a: 'yes' }, { q: 'gone?', dismissedAt: 'x' }, { q: 'open?', askedAt: 't' }] },
    { id: 'b', humanQA: [{ q: '   ' }] },
    { id: 'c' },
  ]);
  assert.deepEqual(asks.map((a) => [a.cardId, a.index, a.q]), [['a', 2, 'open?']]);
});

test('each open ask is posted once, saying how to answer it, and its thread is recorded on the entry', async (t) => {
  const file = ledger(t, [card(), { id: 'c2', title: 'Other', humanQA: [{ q: 'Pick one:\n- red\n- blue', askedAt: '2026-11-30T11:00:00.000Z' }] }]);
  const slack = fakeSlack();
  const svc = service(file, slack);
  const r = await svc.pass();
  assert.deepEqual([r.open, r.posted, r.answered, r.errors], [2, 2, 0, []]);
  assert.match(slack.posts[0].text, /\*Which store should the cache use\?\*/);
  assert.match(slack.posts[0].text, /1\. SQLite\n2\. A JSON file/);
  assert.match(slack.posts[0].text, /the number of an option \(1 to 2\)/);
  assert.match(slack.posts[0].text, new RegExp(`Only <@${AARON}>'s new replies are taken; edits are not read`));
  assert.match(slack.posts[1].text, /Reply in this thread in words: numbers are not read as options/, 'bullets are not numbered');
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
  const file = ledger(t, [card({ humanQA: [{ q: Q, askedAt: '2026-11-30T10:00:00.000Z', slack: { channel: CH, ts: '1.1' } }] })]);
  const ask = D.openAsks(read(file))[0];
  const tasks = read(file);
  tasks[0].humanQA[0].dismissedAt = 'x';
  fs.writeFileSync(file, JSON.stringify({ tasks }));
  assert.equal(D.recordAnswer(file, ask, ask.slack, 'y', new Date()).outcome, 'already-answered');
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ ...card(), humanQA: [{ q: 'a different question', askedAt: 'z' }] }] }));
  assert.equal(D.recordAnswer(file, ask, ask.slack, 'y', new Date()).outcome, 'gone');
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ ...card(), humanQA: [{ q: 'a different question', askedAt: ask.askedAt }] }] }));
  assert.equal(D.recordAnswer(file, ask, ask.slack, 'y', new Date()).outcome, 'gone', 'same time, other question');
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
    { id: 'c1', title: 'many', humanQA: Array.from({ length: N }, (_, i) => ({ q: `q${i}`, askedAt: `t${i}`, slack: { channel: CH, ts: `${i}.1` } })) },
    { id: 'tally', n: 0 },
  ]);
  const startAt = Date.now() + 400;
  // The service writes through recordAnswer; the other writer is the board's own write (settleAsk under the ledger
  // lock), in the opposite order, which also bumps a counter on another card each time.
  const script = `
    const loadTs = require(${JSON.stringify(path.join(__dirname, 'load-ts.cjs'))});
    const D = loadTs('src/core/decisions.ts');
    const { updateTaskLedgerFile } = loadTs('src/core/taskLedgerFile.ts');
    const [file, who, n, startAt] = process.argv.slice(1);
    const asks = D.openAsks(JSON.parse(require('fs').readFileSync(file, 'utf8')).tasks);
    while (Date.now() < Number(startAt)) {}
    let won = 0;
    if (who === 'service') {
      for (const ask of asks) if (D.recordAnswer(file, ask, ask.slack, 'slack', new Date(), { waitMs: 30000 }).outcome === 'recorded') won++;
    } else {
      for (const ask of asks.reverse()) updateTaskLedgerFile(file, (cards) => {
        const r = D.settleAsk(cards, 'c1', { index: ask.index, q: ask.q, askedAt: ask.askedAt }, { a: 'board', answeredAt: 'now' });
        if (r.outcome === 'settled') won++;
        return (r.next ?? cards).map((c) => (c.id === 'tally' ? { ...c, n: c.n + 1 } : c));
      }, { waitMs: 30000 });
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
  assert.equal(c1.humanQA.filter((e) => e.slack).length, N, 'every entry keeps its thread');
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
  assert.deepEqual(await D.slackWebApi('x', 50, fakeRequest({ ok: true, bot_id: 'B7' })).whoami(), { ok: true, botId: 'B7' });
  assert.deepEqual(await D.slackWebApi('x', 50, fakeRequest({ ok: true, user_id: 'U7' })).whoami(), { ok: false, error: 'not a bot token' });
  sent.length = 0;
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

// ---- a recorded thread is used only when the service's own record says it posted it for that entry ----

/** A ledger whose one open ask already names `slack`, a workspace holding that thread with `root` first, and
 *  (unless `inRecord` is false) the service's record saying it posted that thread for that ask. */
async function recorded(t, slack, root, { extraCards = [], inRecord = true } = {}) {
  const file = ledger(t, [card({ humanQA: [{ q: Q, askedAt: 'x', slack }] }), ...extraCards]);
  if (inRecord) {
    fs.writeFileSync(stateOf(file), JSON.stringify({ version: 1, hive: HIVE(file), since: OLD, handled: [],
      threads: { [`${slack.channel}:${slack.ts}`]: { cardId: 'c1', index: 0, q: Q, askedAt: 'x', ...slack } } }));
  }
  const ws = fakeSlack();
  ws.threads.set(slack.ts, [{ ts: slack.ts, ...root }]);
  ws.say(slack.ts, AARON, '1');
  const svc = service(file, ws);
  return { file, ws, svc };
}
const OURS = { bot_id: 'B1', text: '*Decision needed* on Cache store (`c1`)' };

test('a thread the record does not hold is not read, not posted again, and reported once', async (t) => {
  const { file, ws, svc } = await recorded(t, { channel: CH, ts: '50.1' }, OURS, { inRecord: false });
  const first = await svc.pass();
  assert.deepEqual([first.answered, first.errors.length], [0, 1]);
  assert.deepEqual((await svc.pass()).errors, [], 'reported once');
  assert.equal(read(file)[0].humanQA[0].a, undefined);
  assert.equal(ws.posts.length, 0, 'not posted again');
  // Its first message is this bot's post for the card, so the thread is told, once, that replies are not read.
  assert.deepEqual(ws.answers.map((a) => a.text), ['Replies here are no longer read; answer on the board.']);
  assert.equal(ws.fetched, 1, 'read once, for its first message only');
});

test('a thread whose first message is not this bot\'s post for this card is not read', async (t) => {
  for (const root of [{ user: 'U0SOMEONE', text: '(`c1`)' }, { bot_id: 'B2', text: '(`c1`)' }, { bot_id: 'B1', text: '*Decision needed* on Other (`c9`)' }]) {
    const { file, ws, svc } = await recorded(t, { channel: CH, ts: '50.1' }, root);
    const r = await svc.pass();
    assert.deepEqual([r.answered, r.errors.length], [0, 1], JSON.stringify(root));
    assert.equal(read(file)[0].humanQA[0].a, undefined);
    assert.equal(ws.answers.length, 0);
  }
});

test('a thread this service posted is read', async (t) => {
  const { file, svc } = await recorded(t, { channel: CH, ts: '50.1' }, OURS);
  assert.equal((await svc.pass()).answered, 1);
  assert.equal(read(file)[0].humanQA[0].a, '1. SQLite');
});

test('another entry naming a live ask\'s thread neither stops that ask being read nor gets its answer', async (t) => {
  const planted = { id: 'c2', title: 'Planted', humanQA: [{ q: 'Delete it?\n\n1. Yes, delete\n2. No', askedAt: 'y', slack: { channel: CH, ts: '50.1' } }] };
  const { file, svc } = await recorded(t, { channel: CH, ts: '50.1' }, OURS, { extraCards: [planted] });
  const r = await svc.pass();
  assert.equal(r.answered, 1);
  assert.deepEqual(read(file).map((c) => c.humanQA[0].a), ['1. SQLite', undefined]);
  assert.equal(r.errors.length, 1, 'the planted entry is reported');
});

test('a thread posted in the channel used before a channel change is still read', async (t) => {
  const { file, svc } = await recorded(t, { channel: 'C0BEFORE', ts: '50.1' }, OURS);
  assert.equal((await svc.pass()).answered, 1);
  assert.equal(read(file)[0].humanQA[0].a, '1. SQLite');
});

test('an answer is not written when, under the lock, the entry names another thread', (t) => {
  const file = ledger(t, [card({ humanQA: [{ q: Q, askedAt: 'x', slack: { channel: CH, ts: '70.1' } }] }), { id: 'c2', humanQA: [{ q: 'z', a: 'done', slack: { channel: CH, ts: '50.1' } }] }]);
  const ask = D.openAsks(read(file))[0];
  assert.equal(D.recordAnswer(file, ask, { channel: CH, ts: '50.1' }, 'y', new Date()).outcome, 'other-thread');
  assert.equal(D.recordAnswer(file, ask, { channel: 'C0OTHER', ts: '70.1' }, 'y', new Date()).outcome, 'other-thread');
  assert.equal(read(file)[0].humanQA[0].a, undefined);
  assert.equal(D.recordAnswer(file, ask, { channel: CH, ts: '70.1' }, 'y', new Date()).outcome, 'recorded');
});

// ---- a number means the option printed with it ----

test('a number picks the option printed with that label, not the one in that position', () => {
  const menu = D.askMenu('**Which art style?**\n\n5. Ink\n6. Pixel\n7. Clay\n8. Paper');
  assert.deepEqual([menu.kind, menu.first, menu.last], ['numbered', 5, 8]);
  assert.deepEqual(D.answerFromReply('6', menu), { answer: '6. Pixel' });
  assert.deepEqual(D.answerFromReply('2', menu), { refused: 'There is no option 2. Reply with a number from 5 to 8, or with your own answer.' });
  assert.match(D.decisionMessage({ cardId: 'c', title: 'T', index: 0, q: '5. Ink\n6. Pixel' }, AARON), /the number of an option \(5 to 6\)/);
});

test('two lists, a gap or a repeated label offer no numbers: a bare number is refused, words are taken', () => {
  for (const q of ['Steps:\n1. stop\n2. reinstall\n\nThen pick:\n1. keep\n2. drop', '1. a\n3. b', '1. a\n1. b', '1. a\n2. b\nnote\n3. c']) {
    const menu = D.askMenu(q);
    assert.deepEqual(menu, { kind: 'words', why: 'not-one-list' }, q);
    assert.deepEqual(D.answerFromReply('2', menu), { refused: 'Numbers are not read as options for this question. Reply in words.' });
    assert.deepEqual(D.answerFromReply('keep, then drop', menu), { answer: 'keep, then drop' });
    assert.match(D.decisionMessage({ cardId: 'c', title: 'T', index: 0, q }, AARON), /numbers are not read as options/);
  }
  assert.deepEqual(D.askMenu('1. a\n\n2. b'), { kind: 'numbered', options: new Map([[1, 'a'], [2, 'b']]), first: 1, last: 2 }, 'blank lines between items are one list');
});

test('a bulleted ask offers no numbers; an ask with no list takes a number as the answer', () => {
  assert.deepEqual(D.answerFromReply('3', D.askMenu('Retries?\n- context line\n- other')), { refused: 'Numbers are not read as options for this question. Reply in words.' });
  assert.deepEqual(D.answerFromReply('3', D.askMenu('How many retries?')), { answer: '3' });
});

// ---- edits, broadcasts, escaping, and telling the orchestrator first ----

test('an edited reply is not an answer: the thread is told once, and a later new reply is taken', async (t) => {
  const file = ledger(t, [card()]);
  const slack = fakeSlack();
  const svc = service(file, slack);
  await svc.pass();
  const ts = slack.posts[0].ts;
  slack.say(ts, AARON, '2', { edited: { user: AARON, ts: '999.1' } });
  assert.equal((await svc.pass()).answered, 0);
  await svc.pass();
  assert.deepEqual(slack.answers.map((r) => r.text), ['Edited replies are not read. Send your answer as a new reply.']);
  assert.equal(read(file)[0].humanQA[0].a, undefined);
  slack.say(ts, AARON, '1');
  assert.equal((await svc.pass()).answered, 1);
  assert.equal(read(file)[0].humanQA[0].a, '1. SQLite');
});

test('an answer already recorded is not changed by a later edit', async (t) => {
  const file = ledger(t, [card()]);
  const slack = fakeSlack();
  const svc = service(file, slack);
  await svc.pass();
  const ts = slack.posts[0].ts;
  slack.say(ts, AARON, '1');
  await svc.pass();
  const reply = slack.threads.get(ts).find((m) => m.user === AARON);
  Object.assign(reply, { text: '2', edited: { user: AARON, ts: '999.2' } });
  await svc.pass();
  assert.equal(read(file)[0].humanQA[0].a, '1. SQLite');
});

test('a reply also sent to the channel counts; other subtypes do not', async (t) => {
  const file = ledger(t, [card()]);
  const slack = fakeSlack();
  const svc = service(file, slack);
  await svc.pass();
  const ts = slack.posts[0].ts;
  slack.say(ts, AARON, '1', { subtype: 'channel_join' });
  assert.equal((await svc.pass()).answered, 0);
  slack.say(ts, AARON, '2', { subtype: 'thread_broadcast' });
  assert.equal((await svc.pass()).answered, 1);
});

test('the answer is stored as typed, without Slack\'s escaping', async (t) => {
  const file = ledger(t, [card()]);
  const slack = fakeSlack();
  const svc = service(file, slack);
  await svc.pass();
  slack.say(slack.posts[0].ts, AARON, 'timeout &gt; 30 s &amp; retry &lt;3');
  await svc.pass();
  assert.equal(read(file)[0].humanQA[0].a, 'timeout > 30 s & retry <3');
  assert.equal(slack.answers[0].text, 'Recorded: timeout &gt; 30 s &amp; retry &lt;3');
});

test('the orchestrator is told before the confirmation is posted, so a failed confirmation loses no message', async (t) => {
  const file = ledger(t, [card()]);
  const slack = fakeSlack();
  const told = [];
  const svc = service(file, slack, { onAnswered: (ask, a) => told.push(a) });
  await svc.pass();
  slack.say(slack.posts[0].ts, AARON, '1');
  slack.reply = async () => { throw new Error('socket hang up'); };
  const r = await svc.pass();
  assert.deepEqual(told, ['1. SQLite']);
  assert.equal(read(file)[0].humanQA[0].a, '1. SQLite');
  assert.equal(r.errors.length, 1);
});

test('a token that cannot say which bot it is stops the pass before anything is posted', async (t) => {
  const file = ledger(t, [card()]);
  const slack = fakeSlack();
  slack.whoami = async () => ({ ok: false, error: 'invalid_auth' });
  assert.deepEqual((await service(file, slack).pass()).errors, ['auth.test: invalid_auth']);
  assert.equal(slack.posts.length, 0);
});

// ---- the app's Slack listener leaves alone only threads the record holds ----

test('the listener skips a thread the service posted, from the post on, answered or not, and after a restart', async (t) => {
  const file = ledger(t, [card()]);
  const slack = fakeSlack();
  const svc = service(file, slack);
  await svc.pass();
  const ts = slack.posts[0].ts;
  assert.equal(svc.skipsThread(CH, ts), true);
  slack.say(ts, AARON, '1');
  await svc.pass();
  assert.equal(read(file)[0].humanQA[0].a, '1. SQLite');
  assert.equal(svc.skipsThread(CH, ts), true, 'answered');
  assert.equal(service(file, fakeSlack()).skipsThread(CH, ts), true, 'a new service, before any pass');
  assert.equal(svc.skipsThread('C0OTHER', ts), false);
  assert.equal(svc.skipsThread(CH, '1.1'), false);
});

test('the listener skips nothing the record does not hold, nor a recorded thread its entry no longer names', async (t) => {
  const { file, svc } = await recorded(t, { channel: CH, ts: '50.1' }, OURS, { inRecord: false });
  await svc.pass();
  assert.equal(svc.skipsThread(CH, '50.1'), false, 'planted in the ledger only');
  const r = await recorded(t, { channel: CH, ts: '50.1' }, OURS);
  assert.equal(r.svc.skipsThread(CH, '50.1'), true);
  const tasks = read(r.file);
  tasks[0].humanQA[0].slack = { channel: CH, ts: '60.1' };
  fs.writeFileSync(r.file, JSON.stringify({ tasks }));
  assert.equal(r.svc.skipsThread(CH, '50.1'), false, 'the entry names another thread now');
  tasks[0].humanQA = [{ q: 'replaced', slack: { channel: CH, ts: '50.1' } }];
  fs.writeFileSync(r.file, JSON.stringify({ tasks }));
  assert.equal(r.svc.skipsThread(CH, '50.1'), false, 'another question now sits in that place');
  void file;
});

// ---- go-live: a cut-off, a cap, and a record that survives restarts ----

test('switched on for the first time, the service posts only asks asked from then on; a postToSlack card field is ignored', async (t) => {
  const file = ledger(t, [
    { id: 'old', title: 'Old', humanQA: [{ q: 'Old?', askedAt: '2026-11-01T00:00:00.000Z' }] },
    { id: 'undated', title: 'Undated', humanQA: [{ q: 'When?' }] },
    { id: 'optin', title: 'Opted in', postToSlack: true, humanQA: [{ q: 'Old but wanted?', askedAt: '2026-11-01T00:00:00.000Z' }] },
    { id: 'new', title: 'New', humanQA: [{ q: 'New?', askedAt: '2026-11-30T12:00:00.000Z' }] },
  ]);
  fs.rmSync(stateOf(file));
  const slack = fakeSlack();
  const r = await service(file, slack).pass();
  assert.equal(record(file).since, '2026-11-30T12:00:00.000Z', 'the first pass records when the service was switched on');
  assert.deepEqual([r.posted, r.older, r.carried], [1, 3, 0]);
  assert.deepEqual(slack.posts.map((p) => /\(`(\w+)`\)/.exec(p.text)[1]), ['new']);
  assert.equal(r.errors.filter((e) => /"postToSlack" on card optin is ignored/.test(e)).length, 1);
  // A later restart keeps the first cut-off.
  const later = service(file, fakeSlack(), { now: () => new Date('2026-12-05T00:00:00.000Z') });
  await later.pass();
  assert.equal(record(file).since, '2026-11-30T12:00:00.000Z');
});

test('a card opted in in the record has its older asks posted; a seat writing the card cannot opt it in', async (t) => {
  const file = ledger(t, [{ id: 'old', title: 'Old', humanQA: [{ q: 'Old?', askedAt: '2026-11-01T00:00:00.000Z' }] }]);
  fs.writeFileSync(stateOf(file), JSON.stringify({ version: 1, hive: HIVE(file), since: '2026-11-30T00:00:00.000Z', threads: {}, handled: [] }));
  const slack = fakeSlack();
  const svc = service(file, slack);
  // What a seat can do: write tasks.json.
  const tasks = read(file);
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ ...tasks[0], postToSlack: true, decisionsOptIn: true }] }));
  const seat = await svc.pass();
  assert.deepEqual([seat.posted, seat.older], [0, 1]);
  assert.equal(seat.errors.length, 1, 'the ignored field is reported');
  assert.deepEqual((await svc.pass()).errors, [], 'once');
  // What `hive decisions post old` does: write the record, while the service runs.
  fs.writeFileSync(stateOf(file), JSON.stringify({ ...record(file), optIn: ['old'] }));
  assert.equal((await svc.pass()).posted, 1);
  assert.deepEqual(record(file).optIn, ['old'], 'the service\'s own write keeps the opt-in');
});

test('one pass posts at most five asks; the rest go out on later passes', async (t) => {
  const asks = Array.from({ length: 7 }, (_, i) => ({ id: `k${i}`, title: `K${i}`, humanQA: [{ q: `Q${i}?`, askedAt: '2026-11-30T10:00:00.000Z' }] }));
  const file = ledger(t, asks);
  const slack = fakeSlack();
  const svc = service(file, slack);
  assert.deepEqual(Object.entries(await svc.pass()).filter(([k]) => ['posted', 'carried'].includes(k)), [['posted', 5], ['carried', 2]]);
  assert.deepEqual(Object.entries(await svc.pass()).filter(([k]) => ['posted', 'carried'].includes(k)), [['posted', 2], ['carried', 0]]);
  assert.equal(slack.posts.length, 7);
  assert.equal(D.POSTS_PER_PASS, 5);
});

test('a refused reply is answered once, also across a restart', async (t) => {
  const file = ledger(t, [card()]);
  const slack = fakeSlack();
  await service(file, slack).pass();
  slack.say(slack.posts[0].ts, AARON, '7');
  await service(file, slack).pass();
  await service(file, slack).pass();
  assert.equal(slack.answers.length, 1);
  assert.equal(record(file).handled.length, 1);
});

test('a record that cannot be read stops the service: nothing is posted or read, and it is not replaced', async (t) => {
  const file = ledger(t, [card()]);
  fs.writeFileSync(stateOf(file), '{"version":1');
  const slack = fakeSlack();
  const r = await service(file, slack).pass();
  assert.match(r.errors[0], /cannot be read/);
  assert.deepEqual([slack.posts.length, slack.fetched], [0, 0]);
  assert.equal(fs.readFileSync(stateOf(file), 'utf8'), '{"version":1');
});

test('a post is in the record before its thread is written to the ledger, so a failed ledger write never reposts it', async (t) => {
  const file = ledger(t, [card()]);
  const slack = fakeSlack();
  await service(file, slack, { ledger: { link: () => { throw Object.assign(new Error('refused'), { code: 'EPERM' }); } } }).pass();
  assert.equal(Object.keys(record(file).threads).length, 1);
  assert.equal(read(file)[0].humanQA[0].slack, undefined);
  await service(file, slack).pass();
  assert.equal(slack.posts.length, 1);
  assert.deepEqual(read(file)[0].humanQA[0].slack, { channel: CH, ts: slack.posts[0].ts });
});

// ---- a card id two cards carry names no entry for certain ----

for (const where of ['first', 'last']) {
  test(`a forged card with the same id placed ${where}: the operator's reply is written to neither, nothing is skipped, and it is reported once`, async (t) => {
    const forged = { id: 'c1', title: 'Forged', humanQA: [{ q: Q, askedAt: 'x', slack: { channel: CH, ts: '50.1' } }] };
    const { file, ws, svc } = await recorded(t, { channel: CH, ts: '50.1' }, OURS);
    const tasks = read(file);
    fs.writeFileSync(file, JSON.stringify({ tasks: where === 'first' ? [forged, ...tasks] : [...tasks, forged] }));
    const r = await svc.pass();
    assert.equal(r.answered, 0);
    assert.deepEqual(read(file).map((c) => c.humanQA[0].a), [undefined, undefined]);
    assert.equal(r.errors.filter((e) => /duplicate card id/.test(e)).length, 1, 'one report for the one ask the record names');
    assert.equal(ws.fetched, 0, 'the thread is not read');
    assert.equal(svc.skipsThread(CH, '50.1'), false);
    assert.deepEqual((await svc.pass()).errors, [], 'reported once');
  });
}

test('a duplicate card id that appears between reading a reply and writing the answer stops the write', (t) => {
  const file = ledger(t, [card({ humanQA: [{ q: Q, askedAt: 'x', slack: { channel: CH, ts: '50.1' } }] })]);
  const ask = D.openAsks(read(file))[0];
  const tasks = read(file);
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ ...tasks[0], title: 'Forged' }, ...tasks] }));
  assert.equal(D.recordAnswer(file, ask, { channel: CH, ts: '50.1' }, 'y', new Date()).outcome, 'duplicate-card');
  assert.equal(D.recordThread(file, ask, { channel: CH, ts: '60.1' }), false);
  assert.deepEqual(read(file).map((c) => [c.humanQA[0].a, c.humanQA[0].slack.ts]), [[undefined, '50.1'], [undefined, '50.1']]);
});

test('asks on cards that share an id are not posted', async (t) => {
  const file = ledger(t, [card(), card({ title: 'Twin' }), { id: 'c2', title: 'Other', humanQA: [{ q: 'Ship?', askedAt: '2026-11-30T11:00:00.000Z' }] }]);
  const slack = fakeSlack();
  const r = await service(file, slack).pass();
  assert.equal(r.posted, 1);
  assert.match(slack.posts[0].text, /\(`c2`\)/);
});

test('a per-pass cap above five is held at five; a smaller one is kept', async (t) => {
  const asks = Array.from({ length: 7 }, (_, i) => ({ id: `k${i}`, title: `K${i}`, humanQA: [{ q: `Q${i}?`, askedAt: '2026-11-30T10:00:00.000Z' }] }));
  const file = ledger(t, asks);
  const slack = fakeSlack();
  assert.equal((await service(file, slack, { postsPerPass: 6 }).pass()).posted, 5);
  const state = { version: 1, hive: HIVE(file), since: OLD, threads: {}, handled: [] };
  const open = D.openAsks(asks);
  assert.equal(D.planPosts(open, state, 50).post.length, 5);
  assert.equal(D.planPosts(open, state, 2).post.length, 2);
});

// ---- a lost record never lets an ask be posted twice ----

const marker = (file) => path.join(path.dirname(file), 'decisions-activated.json');

test('the hive is marked as posted to before the first post', async (t) => {
  const file = ledger(t, [card()]);
  assert.equal(fs.existsSync(marker(file)), false);
  await service(file, fakeSlack()).pass();
  assert.deepEqual(JSON.parse(fs.readFileSync(marker(file), 'utf8')), { since: OLD });
});

test('with the record lost between a post and its ledger write, an opted-in ask is not posted again; newer asks still are', async (t) => {
  const file = ledger(t, [card({ humanQA: [{ q: Q, askedAt: '2026-11-01T00:00:00.000Z' }] })]);
  fs.writeFileSync(stateOf(file), JSON.stringify({ version: 1, hive: HIVE(file), since: '2026-11-30T00:00:00.000Z', threads: {}, handled: [], optIn: ['c1'] }));
  const slack = fakeSlack();
  // The post is recorded, then the ledger write fails: the entry names no thread.
  await service(file, slack, { ledger: { link: () => { throw Object.assign(new Error('refused'), { code: 'EPERM' }); } } }).pass();
  assert.equal(slack.posts.length, 1);
  assert.equal(read(file)[0].humanQA[0].slack, undefined);
  fs.rmSync(stateOf(file));
  const svc = service(file, slack);
  const r = await svc.pass();
  assert.equal(slack.posts.length, 1, 'not posted again');
  assert.equal(r.errors.filter((e) => /record was missing/.test(e)).length, 1);
  assert.deepEqual([record(file).since, record(file).lostAt], ['2026-11-30T12:00:00.000Z', '2026-11-30T12:00:00.000Z']);
  assert.deepEqual((await svc.pass()).errors, [], 'reported once');
  // Opting the card in again does not let its older ask through.
  fs.writeFileSync(stateOf(file), JSON.stringify({ ...record(file), optIn: ['c1'] }));
  assert.equal((await svc.pass()).posted, 0);
  assert.equal(slack.posts.length, 1);
  const tasks = read(file);
  tasks.push({ id: 'c9', title: 'New', humanQA: [{ q: 'New?', askedAt: '2026-11-30T12:00:00.000Z' }] });
  fs.writeFileSync(file, JSON.stringify({ tasks }));
  assert.equal((await svc.pass()).posted, 1, 'an ask asked from the new cut-off on is posted');
});

test('an entry naming a thread also shows the service ran here, without the marker', async (t) => {
  const file = ledger(t, [card(), { id: 'c2', humanQA: [{ q: 'z', a: 'done', slack: { channel: CH, ts: '9.9' } }] }]);
  fs.rmSync(stateOf(file));
  const slack = fakeSlack();
  const r = await service(file, slack).pass();
  assert.deepEqual([r.posted, slack.posts.length], [0, 0]);
  assert.equal(typeof record(file).lostAt, 'string');
});

test('when the marker cannot be written, nothing is posted', { skip: process.getuid?.() === 0 ? 'root ignores the folder mode' : false }, async (t) => {
  const file = ledger(t, [card()]);
  const slack = fakeSlack();
  // The record lives in the app's data folder, not the hive: only the hive is read-only here.
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'md-decisions-data-'));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  fs.copyFileSync(stateOf(file), path.join(data, 'decisions-state.json'));
  fs.chmodSync(path.dirname(file), 0o555);
  let r;
  try { r = await service(file, slack, { statePath: path.join(data, 'decisions-state.json') }).pass(); } finally { fs.chmodSync(path.dirname(file), 0o755); }
  assert.equal(slack.posts.length, 0);
  assert.match(r.errors.join('\n'), /activation marker could not be written/);
});

test('an opt-in written while a pass is posting is kept when the service records its post', async (t) => {
  const file = ledger(t, [card()]);
  const slack = fakeSlack();
  const post = slack.post;
  slack.post = async (...a) => {
    // `hive decisions post other` lands between the service's read of the record and its write.
    fs.writeFileSync(stateOf(file), JSON.stringify({ ...record(file), optIn: ['other'] }));
    return post(...a);
  };
  assert.equal((await service(file, slack).pass()).posted, 1);
  assert.deepEqual(record(file).optIn, ['other']);
  assert.equal(Object.keys(record(file).threads).length, 1);
});

// ---- one record per hive ----

/** A hive folder holding twelve open asks, all asked long before now, and nothing else. */
function oldHive(t, root) {
  fs.mkdirSync(root, { recursive: true });
  const asks = Array.from({ length: 12 }, (_, i) => ({ id: `o${i}`, title: `O${i}`, humanQA: [{ q: `Old ${i}?`, askedAt: '2026-11-01T00:00:00.000Z' }] }));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: asks }));
  return path.join(root, 'tasks.json');
}

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('two hives sharing a data folder each get their own record: a second hive posts none of its old asks', async (t) => {
  const data = tmp(t, 'md-decisions-data-');
  const base = tmp(t, 'md-decisions-hives-');
  const a = ledger(t, [card()]);
  const recA = S.decisionsStatePath(data, path.dirname(a));
  // Hive A has run for a long time: its cut-off is old.
  fs.writeFileSync(recA, JSON.stringify({ version: 1, hive: HIVE(a), since: OLD, threads: {}, handled: [] }));
  assert.equal((await service(a, fakeSlack(), { statePath: recA }).pass()).posted, 1);
  const b = oldHive(t, path.join(base, 'b'));
  const recB = S.decisionsStatePath(data, path.dirname(b));
  assert.notEqual(recB, recA);
  const slack = fakeSlack();
  const r = await service(b, slack, { statePath: recB }).pass();
  assert.deepEqual([r.posted, r.older, slack.posts.length], [0, 12, 0]);
  assert.equal(JSON.parse(fs.readFileSync(recB, 'utf8')).since, '2026-11-30T12:00:00.000Z');
});

test('a record copied from another hive is never used: the hive starts as on a first run', async (t) => {
  const a = ledger(t, [card()]);
  const b = oldHive(t, path.join(tmp(t, 'md-decisions-hives-'), 'b'));
  const recB = path.join(path.dirname(b), 'record.json');
  fs.writeFileSync(recB, JSON.stringify({ version: 1, hive: HIVE(a), since: OLD, threads: { [`${CH}:50.1`]: { cardId: 'o0', index: 0, q: 'Old 0?', askedAt: '2026-11-01T00:00:00.000Z', channel: CH, ts: '50.1' } }, handled: [], optIn: ['o1'] }));
  const svc = service(b, fakeSlack(), { statePath: recB });
  assert.equal(svc.skipsThread(CH, '50.1'), false, 'the copied thread map is not believed');
  const r = await svc.pass();
  assert.deepEqual([r.posted, r.older], [0, 12], 'neither the copied cut-off nor the copied opt-in is used');
  const now = JSON.parse(fs.readFileSync(recB, 'utf8'));
  assert.deepEqual([now.hive.path, now.since, now.optIn], [HIVE(b).path, '2026-11-30T12:00:00.000Z', undefined]);
});

test('a hive folder moved away and replaced by a new one at the same path does not inherit the old record', async (t) => {
  const base = tmp(t, 'md-decisions-hives-');
  const data = tmp(t, 'md-decisions-data-');
  const root = path.join(base, 'hive');
  const first = oldHive(t, root);
  const rec = S.decisionsStatePath(data, root);
  fs.writeFileSync(rec, JSON.stringify({ version: 1, hive: HIVE(first), since: OLD, threads: {}, handled: [] }));
  fs.renameSync(root, path.join(base, 'hive-old'));
  const fresh = oldHive(t, root);
  assert.equal(S.decisionsStatePath(data, root), rec, 'same path, same file name');
  const slack = fakeSlack();
  const r = await service(fresh, slack, { statePath: rec }).pass();
  assert.deepEqual([r.posted, slack.posts.length], [0, 0]);
  assert.equal(JSON.parse(fs.readFileSync(rec, 'utf8')).hive.ino, HIVE(fresh).ino);
});

test('a hive folder moved to a new path, its record copied after it, is a new hive there', async (t) => {
  const base = tmp(t, 'md-decisions-hives-');
  const data = tmp(t, 'md-decisions-data-');
  const first = oldHive(t, path.join(base, 'here'));
  const was = HIVE(first);
  const recHere = S.decisionsStatePath(data, path.join(base, 'here'));
  fs.writeFileSync(recHere, JSON.stringify({ version: 1, hive: was, since: OLD, threads: {}, handled: [] }));
  fs.renameSync(path.join(base, 'here'), path.join(base, 'there'));
  const moved = path.join(base, 'there', 'tasks.json');
  assert.equal(HIVE(moved).ino, was.ino, 'a rename keeps the folder');
  const rec = S.decisionsStatePath(data, path.join(base, 'there'));
  fs.copyFileSync(recHere, rec);
  assert.equal((await service(moved, fakeSlack(), { statePath: rec }).pass()).posted, 0);
});

// ---- the app's own move of its home carries the record; nothing else rebinds one ----

/** A hive at `root` with one ask posted to thread 50.1, and its record in `data` vouching for that thread. */
function postedHive(root, data) {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({ tasks: [card({ humanQA: [{ q: Q, askedAt: 'x', slack: { channel: CH, ts: '50.1' } }] })] }));
  fs.writeFileSync(path.join(root, 'decisions-activated.json'), '{}');
  fs.writeFileSync(S.decisionsStatePath(data, root), JSON.stringify({ version: 1, hive: S.hiveIdentity(root), since: OLD, handled: [], optIn: ['c1'],
    threads: { [`${CH}:50.1`]: { cardId: 'c1', index: 0, q: Q, askedAt: 'x', channel: CH, ts: '50.1' } } }));
  return file;
}
const workspaceWith50 = () => { const ws = fakeSlack(); ws.threads.set('50.1', [{ ts: '50.1', ...OURS }]); ws.say('50.1', AARON, '1'); return ws; };

test('after the app moves its home, a posted ask is still the service\'s: skipped by the listener, and its reply read', async (t) => {
  const base = tmp(t, 'md-decisions-move-');
  const data = tmp(t, 'md-decisions-data-');
  const oldHive = path.join(base, 'home1', 'hive');
  postedHive(oldHive, data);
  const oldRecord = S.decisionsStatePath(data, oldHive);
  // What config:changeHome does: copy the hive, then carry the record.
  fs.cpSync(oldHive, path.join(base, 'home2', 'hive'), { recursive: true });
  const newHive = path.join(base, 'home2', 'hive');
  assert.equal(S.carryDecisionsState(data, oldHive, newHive), true);
  const rec = JSON.parse(fs.readFileSync(S.decisionsStatePath(data, newHive), 'utf8'));
  assert.deepEqual([rec.hive, rec.since, rec.optIn, Object.keys(rec.threads)], [S.hiveIdentity(newHive), OLD, ['c1'], [`${CH}:50.1`]]);
  assert.equal(fs.existsSync(oldRecord), false);
  assert.equal(fs.existsSync(`${oldRecord}.moved`), true, 'the old record is set aside, not deleted');
  const file = path.join(newHive, 'tasks.json');
  const svc = service(file, workspaceWith50(), { statePath: S.decisionsStatePath(data, newHive) });
  assert.equal(svc.skipsThread(CH, '50.1'), true);
  assert.equal((await svc.pass()).answered, 1);
  assert.equal(read(file)[0].humanQA[0].a, '1. SQLite');
});

test('a record copied by hand next to a moved hive is still ignored, and the ask is not silently lost', async (t) => {
  const base = tmp(t, 'md-decisions-move-');
  const data = tmp(t, 'md-decisions-data-');
  const oldHive = path.join(base, 'home1', 'hive');
  postedHive(oldHive, data);
  const newHive = path.join(base, 'home2', 'hive');
  fs.cpSync(oldHive, newHive, { recursive: true });
  fs.copyFileSync(S.decisionsStatePath(data, oldHive), S.decisionsStatePath(data, newHive));
  const file = path.join(newHive, 'tasks.json');
  const ws = workspaceWith50();
  const svc = service(file, ws, { statePath: S.decisionsStatePath(data, newHive) });
  assert.equal(svc.skipsThread(CH, '50.1'), false);
  const r = await svc.pass();
  assert.deepEqual([r.answered, r.unread], [0, 1]);
  assert.equal(read(file)[0].humanQA[0].a, undefined);
  assert.match(r.errors.join('\n'), /1 ask posted to Slack is no longer read there; answer it on the board \(c1\)/);
  assert.deepEqual(ws.answers.map((a) => a.text), ['Replies here are no longer read; answer on the board.']);
  await svc.pass();
  await service(file, ws, { statePath: S.decisionsStatePath(data, newHive) }).pass();
  assert.equal(ws.answers.length, 1, 'each thread is told once, across restarts too');
});

test('a thread named by a hand-written field is counted but never posted to', async (t) => {
  const { ws, svc } = await recorded(t, { channel: CH, ts: '50.1' }, { user: 'U0SOMEONE', text: 'chatter' }, { inRecord: false });
  const r = await svc.pass();
  assert.equal(r.unread, 1);
  assert.equal(ws.answers.length, 0);
  assert.equal(ws.fetched, 1);
  await svc.pass();
  assert.equal(ws.fetched, 1, 'not read again');
});

test('the count is said again when it changes', async (t) => {
  const { file, svc } = await recorded(t, { channel: CH, ts: '50.1' }, OURS, { inRecord: false });
  assert.equal((await svc.pass()).errors.length, 1);
  assert.equal((await svc.pass()).errors.length, 0);
  const tasks = read(file);
  tasks.push({ id: 'c2', title: 'Two', humanQA: [{ q: 'Two?', askedAt: 'y', slack: { channel: CH, ts: '60.1' } }] });
  fs.writeFileSync(file, JSON.stringify({ tasks }));
  assert.match((await svc.pass()).errors.join('\n'), /^2 asks posted to Slack are no longer read there/);
});

// ---- a move never runs beside a pass ----

test('a post in flight when the move is asked for is recorded once, carried, and not posted again from the moved hive', async (t) => {
  const { DecisionsHost } = loadTs('src/main/decisionsHost.ts');
  const base = tmp(t, 'md-decisions-latch-');
  const data = tmp(t, 'md-decisions-data-');
  const oldHive = path.join(base, 'home1', 'hive');
  fs.mkdirSync(oldHive, { recursive: true });
  const oldLedger = path.join(oldHive, 'tasks.json');
  fs.writeFileSync(oldLedger, JSON.stringify({ tasks: [card()] }));
  fs.writeFileSync(S.decisionsStatePath(data, oldHive), JSON.stringify({ version: 1, hive: S.hiveIdentity(oldHive), since: OLD, threads: {}, handled: [] }));
  let open;
  const latch = new Promise((r) => { open = r; });
  const slack = fakeSlack();
  const post = slack.post;
  slack.post = async (...a) => { slack.inFlight = true; await latch; return post(...a); };
  const host = new DecisionsHost({
    settings: () => ({ decisionsEnabled: true, decisionsSlackChannel: CH, decisionsSlackUserId: AARON }),
    ledgerPath: () => oldLedger, dataDir: () => data, readToken: async () => 'xoxb-fake', makeSlack: () => slack, intervalMs: 60_000,
  });
  t.after(() => { open(); return host.stop(); });
  await host.start();
  const end = Date.now() + 5000;
  while (!slack.inFlight) { assert.ok(Date.now() < end); await new Promise((r) => setTimeout(r, 5)); }
  // config:changeHome: stop the service, and only then copy and carry.
  const stopping = host.stop();
  const early = await Promise.race([stopping, new Promise((r) => setTimeout(() => r('waiting'), 100))]);
  assert.equal(early, 'waiting', 'stop() waits for the post in flight');
  open();
  assert.equal(await stopping, true);
  const newHive = path.join(base, 'home2', 'hive');
  fs.cpSync(oldHive, newHive, { recursive: true });
  S.carryDecisionsState(data, oldHive, newHive);
  assert.equal(slack.posts.length, 1);
  const rec = JSON.parse(fs.readFileSync(S.decisionsStatePath(data, newHive), 'utf8'));
  assert.deepEqual(Object.keys(rec.threads), [`${CH}:${slack.posts[0].ts}`], 'the carried record holds the post');
  const newLedger = path.join(newHive, 'tasks.json');
  assert.deepEqual(read(newLedger)[0].humanQA[0].slack, { channel: CH, ts: slack.posts[0].ts });
  const r = await service(newLedger, slack, { statePath: S.decisionsStatePath(data, newHive) }).pass();
  assert.deepEqual([r.posted, r.unread, slack.posts.length], [0, 0, 1], 'nothing posted again');
});

test('a damaged or locked record blocks a move before anything is copied; a missing or foreign one does not', (t) => {
  const data = tmp(t, 'md-decisions-data-');
  const hiveDir = tmp(t, 'md-decisions-hive-');
  assert.equal(S.decisionsMoveBlocker(data, hiveDir), null, 'no record');
  const rec = S.decisionsStatePath(data, hiveDir);
  fs.writeFileSync(rec, JSON.stringify({ version: 1, hive: S.hiveIdentity(data), since: OLD, threads: {}, handled: [] }));
  assert.equal(S.decisionsMoveBlocker(data, hiveDir), null, "another hive's record is not carried, so it blocks nothing");
  fs.writeFileSync(rec, '{"version":1');
  assert.match(S.decisionsMoveBlocker(data, hiveDir), /cannot be read or is in use .*Nothing was copied/);
  fs.writeFileSync(rec, JSON.stringify({ version: 1, hive: S.hiveIdentity(hiveDir), since: OLD, threads: {}, handled: [] }));
  let inside;
  S.updateDecisionsState(rec, S.hiveIdentity(hiveDir), () => { inside = S.decisionsMoveBlocker(data, hiveDir); return null; });
  assert.match(inside, /cannot be read or is in use/);
});
