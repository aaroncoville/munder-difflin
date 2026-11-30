'use strict';

// The board answers and dismisses an ask by changing that one entry under the ledger lock. It used to send the
// card's whole humanQA list from its own copy, which keeps five fields of each entry and may be seconds old, so a
// board answer erased the Slack thread an ask was posted in, and could undo an answer given in Slack.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');
const { allCommitsIdle } = loadTs('src/core/hiveCommit.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const D = loadTs('src/core/decisions.ts');

const T1 = '2026-11-30T10:00:00.000Z';
const T2 = '2026-11-30T10:05:00.000Z';

function floor(t, humanQA) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-board-ask-'));
  t.after(async () => { await allCommitsIdle(); fs.rmSync(home, { recursive: true, force: true }); });
  const hive = new HiveManager(() => home);
  hive.ensureHive();
  const file = path.join(hive.root(), 'tasks.json');
  assert.equal(hive.addTask({ id: 'c1', title: 'Two asks', status: 'blocked', dependsOn: [], priority: 3, createdAt: T1, humanQA }), true);
  return { hive, file, entries: () => JSON.parse(fs.readFileSync(file, 'utf8')).tasks[0].humanQA };
}

test('a board answer given after the ask was posted keeps the thread, so it stays a decision thread', (t) => {
  const { hive, file, entries } = floor(t, [{ q: 'Ship it?', askedAt: T1 }]);
  const ask = D.openAsks(JSON.parse(fs.readFileSync(file, 'utf8')).tasks)[0];
  assert.equal(D.recordThread(file, ask, { channel: 'C1', ts: '100.1' }), true);
  // The board's copy predates the thread; it names the ask by question and time only.
  assert.equal(hive.settleAsk('c1', { index: 0, q: 'Ship it?', askedAt: T1 }, { a: 'yes', answeredAt: T2 }), 'settled');
  assert.deepEqual(entries()[0], { q: 'Ship it?', askedAt: T1, slack: { channel: 'C1', ts: '100.1' }, a: 'yes', answeredAt: T2 });
  assert.equal(D.isDecisionThread(file, 'C1', '100.1'), true);
});

test('a board answer to one ask leaves an answer given in Slack to another ask on the card', (t) => {
  const { hive, file, entries } = floor(t, [{ q: 'First?', askedAt: T1 }, { q: 'Second?', askedAt: T2 }]);
  const [first] = D.openAsks(JSON.parse(fs.readFileSync(file, 'utf8')).tasks);
  D.recordThread(file, first, { channel: 'C1', ts: '100.1' });
  assert.equal(D.recordAnswer(file, first, { channel: 'C1', ts: '100.1' }, 'from Slack', new Date(T2)).outcome, 'recorded');
  assert.equal(hive.settleAsk('c1', { index: 1, q: 'Second?', askedAt: T2 }, { a: 'from the board', answeredAt: T2 }), 'settled');
  assert.deepEqual(entries().map((e) => [e.a, e.answeredVia, e.slack?.ts]), [['from Slack', 'slack', '100.1'], ['from the board', undefined, undefined]]);
});

test('a board answer to an ask answered in Slack first is refused, and the Slack answer stays', (t) => {
  const { hive, file, entries } = floor(t, [{ q: 'Ship it?', askedAt: T1 }]);
  const [ask] = D.openAsks(JSON.parse(fs.readFileSync(file, 'utf8')).tasks);
  D.recordThread(file, ask, { channel: 'C1', ts: '100.1' });
  D.recordAnswer(file, ask, { channel: 'C1', ts: '100.1' }, 'from Slack', new Date(T2));
  assert.equal(hive.settleAsk('c1', { index: 0, q: 'Ship it?', askedAt: T1 }, { a: 'from the board', answeredAt: T2 }), 'already-answered');
  assert.equal(hive.settleAsk('c1', { index: 0, q: 'Ship it?', askedAt: T1 }, { dismissedAt: T2 }), 'already-answered');
  assert.equal(entries()[0].a, 'from Slack');
  assert.equal(entries()[0].dismissedAt, undefined);
});

test('a board dismissal changes only the dismissed entry, and an ask that is not there is reported as gone', (t) => {
  const { hive, entries } = floor(t, [{ q: 'Ship it?', askedAt: T1, slack: { channel: 'C1', ts: '100.1' }, note: 'kept' }]);
  assert.equal(hive.settleAsk('c1', { index: 0, q: 'Ship it?', askedAt: T1 }, { dismissedAt: T2 }), 'settled');
  assert.deepEqual(entries()[0], { q: 'Ship it?', askedAt: T1, slack: { channel: 'C1', ts: '100.1' }, note: 'kept', dismissedAt: T2 });
  assert.equal(hive.settleAsk('c1', { index: 0, q: 'Another?', askedAt: T1 }, { dismissedAt: T2 }), 'gone');
  assert.equal(hive.settleAsk('nope', { index: 0, q: 'Ship it?', askedAt: T1 }, { dismissedAt: T2 }), 'gone');
});

for (const [name, askedAt] of [['dated', T1], ['undated', undefined]]) {
  test(`two identical ${name} asks with their own threads: the answer lands on the entry the board named`, (t) => {
    const same = { q: 'Ship it?', ...(askedAt ? { askedAt } : {}) };
    const { hive, entries } = floor(t, [{ ...same, slack: { channel: 'C1', ts: '100.1' } }, { ...same, slack: { channel: 'C1', ts: '100.2' } }]);
    assert.equal(hive.settleAsk('c1', { index: 1, q: 'Ship it?', askedAt }, { a: 'yes', answeredAt: T2 }), 'settled');
    assert.deepEqual(entries().map((e) => [e.slack.ts, e.a]), [['100.1', undefined], ['100.2', 'yes']]);
  });
}

test('a place that no longer holds the named ask is refused, and no other entry is searched', (t) => {
  const { hive, entries } = floor(t, [{ q: 'Ship it?', askedAt: T1 }, { q: 'Ship it?', askedAt: T1 }]);
  assert.equal(hive.settleAsk('c1', { index: 2, q: 'Ship it?', askedAt: T1 }, { a: 'yes', answeredAt: T2 }), 'gone');
  assert.equal(hive.settleAsk('c1', { index: 1, q: 'Ship it now?', askedAt: T1 }, { a: 'yes', answeredAt: T2 }), 'gone');
  assert.equal(hive.settleAsk('c1', { index: 1, q: 'Ship it?', askedAt: T2 }, { a: 'yes', answeredAt: T2 }), 'gone');
  assert.deepEqual(entries().map((e) => e.a), [undefined, undefined]);
});

for (const where of ['first', 'last']) {
  test(`with a second card of the same id placed ${where}, a board answer writes nothing and says the card changed`, (t) => {
    const { hive, file } = floor(t, [{ q: 'Ship it?', askedAt: T1 }]);
    const tasks = JSON.parse(fs.readFileSync(file, 'utf8')).tasks;
    const twin = { ...tasks[0], title: 'Twin' };
    fs.writeFileSync(file, JSON.stringify({ tasks: where === 'first' ? [twin, ...tasks] : [...tasks, twin] }));
    assert.equal(hive.settleAsk('c1', { index: 0, q: 'Ship it?', askedAt: T1 }, { a: 'yes', answeredAt: T2 }), 'gone');
    assert.equal(hive.settleAsk('c1', { index: 0, q: 'Ship it?', askedAt: T1 }, { dismissedAt: T2 }), 'gone');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).tasks.map((c) => [c.humanQA[0].a, c.humanQA[0].dismissedAt]), [[undefined, undefined], [undefined, undefined]]);
  });
}
