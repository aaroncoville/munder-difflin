'use strict';
// A normal quit while a scheduled run's CLI is working stops that run: its process group is signalled and waited for
// (within a bound), and the run is recorded as stopped by quit. The CLI is stopped before it reports what it spent,
// so the run gets no cost row, and it does not count toward the pause for unrecorded cost rows. Its slot is not run
// again. God is told once per quit that stopped a run, and the status lists the run. A run cannot yet outlive the app.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const { at, floor, taskDef, headlessRun, ledgerRows, mail } = require('./scheduler-fixtures.cjs');

const S = loadTs('src/core/scheduler/store.ts');
const V = loadTs('src/core/scheduler/service.ts');
const { schedulerStatus } = loadTs('src/core/scheduler/scheduler.ts');

const LIMIT = { timeout: 30_000 };

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** A runner whose "CLI" is a detached sleep in a process group of its own, ending only when it is signalled. */
function sleeper(started) {
  return () => async (job) => {
    const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    job.onProcess({ pid: child.pid, pgid: child.pid });
    started.push({ job, pid: child.pid });
    const { code, signal } = await new Promise((r) => child.on('exit', (c, sig) => r({ code: c, signal: sig })));
    return { run: headlessRun(0, { ok: false, outcome: 'failed', exitCode: code, signal, totalCostUsd: null, stdout: '', error: `killed by ${signal}` }), done: false, doneReason: 'no output' };
  };
}

function setup(t, clock) {
  const f = floor(t);
  const tasksDir = path.join(f.base, 'scheduled-tasks');
  fs.mkdirSync(tasksDir);
  fs.writeFileSync(path.join(tasksDir, 'scan.json'), JSON.stringify(taskDef(f)));
  const timers = [];
  const started = [];
  const o = {
    settings: { enabled: true }, hiveRoot: () => f.hiveRoot, tasksDir, settingsDir: path.join(f.base, 'seat-settings'),
    openStore: () => S.openSchedulerStore({ path: f.dbPath, hiveRoots: [f.hiveRoot] }),
    runner: sleeper(started), now: () => clock.now, log: () => {}, processTable: async () => [],
    setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval: () => {},
  };
  t.after(() => { for (const s of started) try { process.kill(-s.pid, 'SIGKILL'); } catch { /* gone */ } });
  return { f, o, timers, started };
}

async function until(cond, ms = 10_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** After a quit stopped the slot's run: the process is gone, the run is recorded as stopped by quit with no cost row,
 *  god was told once, and a scheduler started again runs nothing for that slot. */
async function stoppedByQuit(t, s, clock, pid) {
  assert.equal(alive(pid), false, 'the CLI\'s process is gone');
  const store = S.openSchedulerStore({ path: s.f.dbPath, hiveRoots: [s.f.hiveRoot] });
  t.after(() => store.close());
  const [run] = store.runs();
  assert.equal(run.state, 'failed');
  assert.match(run.failure, /stopped by quit/);
  assert.equal(run.costState, 'none');
  assert.match(run.costReason, /stopped by quit before the CLI reported its cost/);
  assert.equal(ledgerRows(s.f).filter((r) => r.run_id).length, 0, 'no cost row');
  const status = schedulerStatus(store, { now: clock.now });
  assert.deepEqual(status.paused, [], 'it does not count toward the pause');
  assert.deepEqual(status.stoppedByQuit.map((r) => [r.taskId, r.runId]), [['daily-scan', run.id]]);
  const told = mail(s.f).filter((m) => /stopped by quit/i.test(m.subject));
  assert.equal(told.length, 1, 'god is told once');
  assert.ok(told[0].body.includes(run.id) && told[0].body.includes('daily-scan'));
  store.close();

  const again = V.startSchedulerService(s.o);
  await again.ready;
  await again.stop(0);
  assert.equal(s.started.length, 1, 'the slot is not run again');
}

test('Given a quit while the first tick\'s run is working, when the scheduler is stopped, then the run is stopped and recorded once, and its slot is not run again', LIMIT, async (t) => {
  const clock = { now: at(1, 7, 20) };
  const s = setup(t, clock);
  const store = S.openSchedulerStore({ path: s.f.dbPath, hiveRoots: [s.f.hiveRoot] });
  store.putTask(taskDef(s.f), at(0, 6));
  store.close();
  const service = V.startSchedulerService(s.o);
  await until(() => s.started.length === 1);
  await service.stop();
  await stoppedByQuit(t, s, clock, s.started[0].pid);
});

test('Given a quit while a later tick\'s run is working, when the scheduler is stopped, then the run is stopped and recorded once, and its slot is not run again', LIMIT, async (t) => {
  const clock = { now: at(1, 7) };
  const s = setup(t, clock);
  const service = V.startSchedulerService(s.o);
  await service.ready;
  assert.equal(s.started.length, 0);
  clock.now = at(1, 7, 20);
  void s.timers[0]();
  await until(() => s.started.length === 1);
  await service.stop();
  await stoppedByQuit(t, s, clock, s.started[0].pid);
});

test('Given a CLI that ignores SIGTERM, when the scheduler is stopped, then its group is killed and the run is still recorded as stopped by quit', LIMIT, async (t) => {
  const clock = { now: at(1, 7, 20) };
  const s = setup(t, clock);
  const store = S.openSchedulerStore({ path: s.f.dbPath, hiveRoots: [s.f.hiveRoot] });
  store.putTask(taskDef(s.f), at(0, 6));
  store.close();
  const stubborn = () => async (job) => {
    const child = spawn('sh', ['-c', 'trap "" TERM; sleep 30'], { detached: true, stdio: 'ignore' });
    job.onProcess({ pid: child.pid, pgid: child.pid });
    s.started.push({ job, pid: child.pid });
    const { code, signal } = await new Promise((r) => child.on('exit', (c, sig) => r({ code: c, signal: sig })));
    return { run: headlessRun(0, { ok: false, outcome: 'failed', exitCode: code, signal, totalCostUsd: null, stdout: '' }), done: false, doneReason: 'no output' };
  };
  const service = V.startSchedulerService({ ...s.o, runner: stubborn });
  await until(() => s.started.length === 1);
  await service.stop();
  assert.equal(alive(s.started[0].pid), false);
  const check = S.openSchedulerStore({ path: s.f.dbPath, hiveRoots: [s.f.hiveRoot] });
  t.after(() => check.close());
  assert.match(check.runs()[0].failure, /stopped by quit/);
});

test('Given a scheduler that has begun to stop for a quit, when it ticks with a slot due, then no runner starts and the slot is left to run at the next start', LIMIT, async (t) => {
  const { Scheduler } = loadTs('src/core/scheduler/scheduler.ts');
  const f = floor(t);
  const store = S.openSchedulerStore({ path: f.dbPath, hiveRoots: [f.hiveRoot] });
  t.after(() => store.close());
  store.putTask(taskDef(f), at(0, 6));
  let calls = 0;
  const s = new Scheduler({ store, hiveRoot: f.hiveRoot, runner: async () => { calls++; return { run: headlessRun(), done: true, doneReason: null }; }, now: () => at(1, 7, 20) });
  await s.stopForQuit({ waitMs: 0 });
  await s.tick();
  assert.equal(calls, 0);
  assert.deepEqual(store.runs().map((r) => r.state), ['claimed']);
});
