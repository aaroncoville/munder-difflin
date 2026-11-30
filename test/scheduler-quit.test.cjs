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

/** A store with the task due at day 1, 07:20, and a scheduler over it with `runner`. */
function direct(t, runner) {
  const { Scheduler } = loadTs('src/core/scheduler/scheduler.ts');
  const f = floor(t);
  const store = S.openSchedulerStore({ path: f.dbPath, hiveRoots: [f.hiveRoot] });
  t.after(() => store.close());
  store.putTask(taskDef(f), at(0, 6));
  const s = new Scheduler({ store, hiveRoot: f.hiveRoot, runner, now: () => at(1, 7, 20), processTable: async () => [] });
  return { f, store, s, Scheduler };
}

test('Given a quit that begins after a run is set going but before its runner launches the CLI, when the runner goes on, then no CLI is launched and the run is recorded as stopped by quit', LIMIT, async (t) => {
  let go;
  const gate = new Promise((r) => { go = r; });
  let entered;
  const inRunner = new Promise((r) => { entered = r; });
  let spawned = 0;
  const { store, s, f } = direct(t, async (job) => {
    entered();
    await gate;
    job.onLaunch('--settings /x/launch.json ');
    spawned++;
    return { run: headlessRun(), done: true, doneReason: null };
  });
  const tick = s.tick();
  await inRunner;
  const quit = s.stopForQuit({ waitMs: 2000 });
  go();
  const stopped = await quit;
  await tick;
  assert.equal(spawned, 0, 'no CLI was launched');
  assert.deepEqual(stopped.map((x) => x.taskId), ['daily-scan']);
  const [run] = store.runs();
  assert.equal(run.state, 'failed');
  assert.match(run.failure, /stopped by quit/);
  assert.equal(ledgerRows(f).filter((r) => r.run_id).length, 0);
});

test('Given a runner that prepares for 300 ms before it starts its process, when a quit begins meanwhile, then the process is stopped as soon as it is reported and the run is recorded as stopped by quit', LIMIT, async (t) => {
  const pids = [];
  t.after(() => { for (const p of pids) try { process.kill(-p, 'SIGKILL'); } catch { /* gone */ } });
  let entered;
  const inRunner = new Promise((r) => { entered = r; });
  const { store, s } = direct(t, async (job) => {
    entered();
    await new Promise((r) => setTimeout(r, 300));
    const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    pids.push(child.pid);
    job.onProcess({ pid: child.pid, pgid: child.pid });
    const { code, signal } = await new Promise((r) => child.on('exit', (c, sig) => r({ code: c, signal: sig })));
    return { run: headlessRun(0, { ok: false, outcome: 'failed', exitCode: code, signal, totalCostUsd: null, stdout: '' }), done: false, doneReason: 'killed' };
  });
  const tick = s.tick();
  await inRunner;
  const began = Date.now();
  await s.stopForQuit({ termGraceMs: 4000, waitMs: 5000 });
  assert.ok(Date.now() - began < 2500, 'stopped as soon as it was reported, not after the grace for SIGTERM');
  await tick;
  assert.equal(alive(pids[0]), false, 'the late process is gone');
  assert.match(store.runs()[0].failure, /stopped by quit/);
});

test('Given a runner that never reports a process, when the quit\'s bound runs out, then the run is recorded as stopped by quit anyway and the next start runs nothing for its slot', LIMIT, async (t) => {
  let entered;
  const inRunner = new Promise((r) => { entered = r; });
  const { store, s, f, Scheduler } = direct(t, async () => { entered(); return new Promise(() => {}); });
  void s.tick();
  await inRunner;
  const stopped = await s.stopForQuit({ waitMs: 200 });
  assert.equal(stopped.length, 1);
  const [run] = store.runs();
  assert.equal(run.state, 'failed');
  assert.match(run.failure, /stopped by quit/);
  let calls = 0;
  const next = new Scheduler({ store, hiveRoot: f.hiveRoot, runner: async () => { calls++; return { run: headlessRun(), done: true, doneReason: null }; }, now: () => at(1, 7, 30) });
  await next.tick();
  assert.equal(calls, 0);
});

test('Given a run stopped by quit whose CLI is still found by its launch marker at the next start, when the scheduler starts, then that process is killed and reported', LIMIT, async (t) => {
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } });
  const clock = { now: at(1, 8) };
  const s = setup(t, clock);
  const marker = '--settings /x/launch-survivor.json ';
  const store = S.openSchedulerStore({ path: s.f.dbPath, hiveRoots: [s.f.hiveRoot] });
  store.putTask(taskDef(s.f), at(0, 6));
  store.db.prepare(`INSERT INTO scheduler_runs (id, task_id, slot, slot_at, state, snapshot, claimed_at, attempt, failure, runner_marker) VALUES ('r-q', 'daily-scan', '2026-11-21T07:19', ?, 'failed', ?, 1, 1, 'stopped by quit: x', ?)`)
    .run(at(1, 7, 19), JSON.stringify(taskDef(s.f)), marker);
  store.close();
  const logged = [];
  const table = async () => [{ pid: child.pid, parentPid: 1, pgid: child.pid, commandLine: `claude -p ${marker}--setting-sources ` }];
  const service = V.startSchedulerService({ ...s.o, processTable: table, log: (e) => logged.push(e) });
  await service.ready;
  await until(() => !alive(child.pid));
  const row = logged.find((e) => e.kind === 'scheduler-quit-survivors-stopped');
  assert.deepEqual(row.runs, [{ runId: 'r-q', pid: child.pid }]);
  await service.stop(0);
  const again = V.startSchedulerService({ ...s.o, processTable: table, log: (e) => logged.push(e) });
  await again.ready;
  await again.stop(0);
  assert.equal(logged.filter((e) => e.kind === 'scheduler-quit-survivors-stopped').length, 1, 'nothing more to stop at the next start');
});

test('Given a run that ends not ok for its own reason while a quit is under way, when it is recorded, then it is recorded as any other, with its cost row, not as stopped by quit', LIMIT, async (t) => {
  let go;
  const gate = new Promise((r) => { go = r; });
  let entered;
  const inRunner = new Promise((r) => { entered = r; });
  const { store, s, f } = direct(t, async () => { entered(); await gate; return { run: headlessRun(0.02, { ok: false, outcome: 'failed', exitCode: 1, error: 'its own error' }), done: false, doneReason: 'no output' }; });
  const tick = s.tick();
  await inRunner;
  const quit = s.stopForQuit({ waitMs: 2000 });
  go();
  await quit;
  await tick;
  const [run] = store.runs();
  assert.equal(run.state, 'failed');
  assert.doesNotMatch(run.failure, /stopped by quit/);
  assert.equal(ledgerRows(f).filter((r) => r.run_id === run.id).length, 1, 'its cost is recorded');
});

test('Given a run claimed but never started, when a newer slot of its task falls due, then it gives way and only the newer slot runs', LIMIT, async (t) => {
  const calls = [];
  const { store, s, f, Scheduler } = direct(t, async (job) => { calls.push(job.slot); return { run: headlessRun(), done: true, doneReason: null }; });
  await s.stopForQuit({ waitMs: 0 });
  await s.tick();
  assert.deepEqual(store.runs().map((r) => r.state), ['claimed'], 'claimed by a scheduler that was quitting, never started');
  const next = new Scheduler({ store, hiveRoot: f.hiveRoot, runner: async (job) => { calls.push(job.slot); return { run: headlessRun(), done: true, doneReason: null }; }, now: () => at(2, 7, 20) });
  await next.tick();
  assert.deepEqual(calls, ['2026-11-22T07:19']);
  assert.deepEqual(store.runs().map((r) => r.state), ['failed', 'done']);
});

// The survivor sweep acts on a stopped run once, only on a process holding its launch marker as whole arguments, and
// never on the app's own process group.
test('Given runs stopped by quit with launch markers, when the survivor sweep runs, then it signals only a process holding a marker as whole arguments, never the app\'s own group, and looks once per run', LIMIT, async (t) => {
  const { Scheduler } = loadTs('src/core/scheduler/scheduler.ts');
  const f = floor(t);
  const store = S.openSchedulerStore({ path: f.dbPath, hiveRoots: [f.hiveRoot] });
  t.after(() => store.close());
  store.putTask(taskDef(f), at(0, 6));
  const add = (id, marker) => store.db.prepare(`INSERT INTO scheduler_runs (id, task_id, slot, slot_at, state, snapshot, claimed_at, attempt, failure, runner_marker) VALUES (?, 'daily-scan', ?, 1, 'failed', ?, 1, 1, 'stopped by quit: x', ?)`)
    .run(id, `slot-${id}`, JSON.stringify(taskDef(f)), marker);
  add('r-own', '--settings /x/launch-own.json ');
  add('r-part', '--settings /x/launch-part.json ');
  add('r-real', '--settings /x/launch-real.json ');
  const APP_GROUP = 777;
  let reads = 0;
  const table = async () => {
    reads++;
    return [
      { pid: process.pid, parentPid: 1, pgid: APP_GROUP, commandLine: 'electron app' },
      { pid: 5001, parentPid: process.pid, pgid: APP_GROUP, commandLine: 'helper --settings /x/launch-own.json --x' },
      { pid: 5002, parentPid: 1, pgid: 5002, commandLine: 'claude --settings /x/launch-part.json.bak -p' },
      { pid: 5003, parentPid: 1, pgid: 5003, commandLine: 'claude --settings /x/launch-real.json --setting-sources ' },
    ];
  };
  const signalled = [];
  const s = new Scheduler({ store, hiveRoot: f.hiveRoot, runner: async () => { throw new Error('none'); }, processTable: table, kill: (pid, sig) => signalled.push([pid, sig]) });
  const killed = await s.sweepQuitSurvivors();
  assert.deepEqual(killed, [{ runId: 'r-real', pid: 5003 }]);
  assert.deepEqual(signalled, [[-5003, 'SIGKILL']], 'not the app\'s own group, not a longer name');
  assert.equal(reads, 1);
  assert.deepEqual(await s.sweepQuitSurvivors(), []);
  assert.equal(reads, 1, 'each stopped run is looked for once, not at every start');
});

test('Given a runner that, like the shipped one, returns a not-started result when the quit refuses its launch, when it returns, then the run is recorded as stopped by quit and listed', LIMIT, async (t) => {
  let go;
  const gate = new Promise((r) => { go = r; });
  let entered;
  const inRunner = new Promise((r) => { entered = r; });
  const { store, s } = direct(t, async (job) => {
    entered();
    await gate;
    try { job.onLaunch('--settings /x/launch.json '); } catch (e) {
      return { run: headlessRun(0, { ok: false, outcome: 'failed', exitCode: null, totalCostUsd: null, stdout: '', error: `the CLI was not started: its caller refused the launch: ${e.message}` }), done: false, doneReason: 'not started' };
    }
    return { run: headlessRun(), done: true, doneReason: null };
  });
  const tick = s.tick();
  await inRunner;
  const quit = s.stopForQuit({ waitMs: 2000 });
  go();
  const stopped = await quit;
  await tick;
  assert.deepEqual(stopped.map((x) => x.taskId), ['daily-scan']);
  assert.match(store.runs()[0].failure, /stopped by quit/);
});

test('Given a runner that throws for its own reason after a quit has begun, without being refused a launch, when it throws, then the run fails with that reason, not as stopped by quit', LIMIT, async (t) => {
  let go;
  const gate = new Promise((r) => { go = r; });
  let entered;
  const inRunner = new Promise((r) => { entered = r; });
  const { store, s } = direct(t, async () => { entered(); await gate; throw new Error('the seat could not be staged'); });
  const tick = s.tick();
  await inRunner;
  const quit = s.stopForQuit({ waitMs: 2000 });
  go();
  const stopped = await quit;
  await tick;
  assert.deepEqual(stopped, []);
  const [run] = store.runs();
  assert.match(run.failure, /the runner failed: the seat could not be staged/);
});
