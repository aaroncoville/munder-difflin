'use strict';
// A scheduled run spends before its cost row is written. When the ledger refuses the row, the run is kept and the row
// is tried again on every tick; meanwhile the task's later slots go on. But spending that cannot be recorded must not
// go on unbounded: once two of a task's runs have spent with their cost rows still unwritten, the task is paused (no
// run of it starts) until they are recorded. The pause is reported on every tick, shown in the status, and sent to
// god once from the seat's outbox, so it reaches the task board. A run whose cost row was written but whose done mail
// was not does not count.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');
const { at, floor, taskDef, headlessRun, ledgerRows, mail, calls } = require('./scheduler-fixtures.cjs');

const S = loadTs('src/core/scheduler/store.ts');
const { Scheduler, schedulerStatus } = loadTs('src/core/scheduler/scheduler.ts');

const LIMIT = { timeout: 30_000 };

function setup(t) {
  const f = floor(t);
  const store = S.openSchedulerStore({ path: f.dbPath, hiveRoots: [f.hiveRoot] });
  t.after(() => store.close());
  store.putTask(taskDef(f), at(0, 6));
  const runner = async (job) => {
    fs.appendFileSync(f.calls, `${job.runId} ${job.snapshot.prompt}\n`);
    return { run: headlessRun(), done: true, doneReason: null };
  };
  const clock = { now: at(1, 7, 20) };
  const s = new Scheduler({ store, hiveRoot: f.hiveRoot, runner, now: () => clock.now });
  return { f, store, s, clock };
}

/** Puts a folder where the cost ledger is, so no row can be appended; returns a function that puts the file back. */
function blockLedger(f) {
  const saved = fs.readFileSync(f.ledger);
  fs.rmSync(f.ledger);
  fs.mkdirSync(f.ledger);
  return () => { fs.rmSync(f.ledger, { recursive: true }); fs.writeFileSync(f.ledger, saved); };
}

const notices = (f) => mail(f).filter((m) => /paused/i.test(m.subject));

test('Given a ledger that refuses cost rows, when a task\'s second run has spent unrecorded, then the task is paused: no run starts, the pause is reported and shown, and god is told once', LIMIT, async (t) => {
  const { f, store, s, clock } = setup(t);
  const unblock = blockLedger(f);
  const one = await s.tick();
  assert.deepEqual(one.paused, [], 'one unrecorded run does not pause the task');

  clock.now = at(2, 7, 20);
  const two = await s.tick();
  assert.equal(calls(f).length, 2, 'the next slot ran');
  const runIds = store.runs().map((r) => r.id);
  assert.deepEqual(two.paused.map((p) => [p.taskId, p.runs]), [['daily-scan', runIds]]);
  assert.match(two.paused[0].reason, /paused.*cost rows could not be written/);
  assert.deepEqual(schedulerStatus(store, { now: clock.now }).paused.map((p) => [p.taskId, p.runs]), [['daily-scan', runIds]]);
  const [notice] = notices(f);
  assert.equal(notice.to, 'god');
  assert.match(notice.subject, /daily-scan/);
  for (const id of runIds) assert.ok(notice.body.includes(id), `the notice names ${id}`);

  clock.now = at(3, 7, 20);
  const three = await s.tick();
  await s.tick();
  assert.equal(calls(f).length, 2, 'no run started while paused');
  assert.equal(three.paused.length, 1, 'still reported');
  assert.equal(notices(f).length, 1, 'god is told once');

  unblock();
  clock.now = at(3, 7, 25);
  const after = await s.tick();
  assert.deepEqual(after.paused, []);
  assert.deepEqual(schedulerStatus(store, { now: clock.now }).paused, []);
  assert.equal(calls(f).length, 3, 'once the rows are recorded, the latest slot runs');
  for (const r of store.runs()) assert.equal(ledgerRows(f).filter((x) => x.run_id === r.id).length, 1, `one cost row for ${r.id}`);
});

test('Given runs whose cost rows were written but whose done mail was not, when slots go on, then the task is not paused', LIMIT, async (t) => {
  const { f, s, clock } = setup(t);
  fs.rmSync(path.dirname(f.outbox), { recursive: true });
  for (const day of [1, 2, 3]) {
    clock.now = at(day, 7, 20);
    const r = await s.tick();
    assert.deepEqual(r.paused, [], `day ${day}`);
  }
  assert.equal(calls(f).length, 3);
});
