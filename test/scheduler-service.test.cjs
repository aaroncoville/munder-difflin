'use strict';
// The scheduler as the app runs it. It is off unless its setting is exactly { "enabled": true }: off, it opens no
// database, builds no runner and starts no run. On, it reads the task definitions from its private folder (a file
// that does not import is reported and left out, and a task whose file is gone no longer runs), clears launch
// settings files a dead scheduler left, and ticks at once and then on a timer. Ticking at once is what runs a missed
// slot (the app was quit, or the machine asleep, when it fell due) when the app is next up: once, for the latest slot
// only, never a backlog.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');
const { at, floor, taskDef, headlessRun, calls } = require('./scheduler-fixtures.cjs');

const S = loadTs('src/core/scheduler/store.ts');
const V = loadTs('src/core/scheduler/service.ts');

const LIMIT = { timeout: 30_000 };

/** A floor with a private task folder holding `defs`, and service options with a recording runner. */
function setup(t, defs, more = {}) {
  const f = floor(t);
  const tasksDir = path.join(f.base, 'scheduled-tasks');
  fs.mkdirSync(tasksDir);
  for (const [name, def] of Object.entries(defs)) fs.writeFileSync(path.join(tasksDir, name), typeof def === 'string' ? def : JSON.stringify(def));
  const opened = [];
  const built = [];
  const logged = [];
  const timers = [];
  const o = {
    settings: { enabled: true },
    hiveRoot: () => f.hiveRoot,
    tasksDir,
    settingsDir: path.join(f.base, 'seat-settings'),
    openStore: () => { const s = S.openSchedulerStore({ path: f.dbPath, hiveRoots: [f.hiveRoot] }); opened.push(s); t.after(() => s.close()); return s; },
    runner: () => { built.push(1); return async (job) => { fs.appendFileSync(f.calls, `${job.runId} ${job.slot}\n`); return { run: headlessRun(), done: true, doneReason: null }; }; },
    now: () => at(1, 7, 20),
    tickMs: 60_000,
    setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearInterval: () => {},
    processTable: async () => [],
    log: (e) => logged.push(e),
    ...more,
  };
  return { f, o, opened, built, logged, timers };
}

test('Given no setting, or any setting but enabled true, when the settings are read, then the scheduler is off', () => {
  for (const raw of [undefined, null, {}, { enabled: 'true' }, { enabled: 1 }, true, 'on', { enabled: false }]) {
    assert.equal(V.schedulerServiceSettings(raw).enabled, false, JSON.stringify(raw));
  }
  assert.equal(V.schedulerServiceSettings({ enabled: true }).enabled, true);
});

test('Given the scheduler off, when the app starts it with a task long overdue, then it opens no database, builds no runner, starts no run and sets no timer', LIMIT, async (t) => {
  const s = setup(t, { 'scan.json': {} });
  fs.writeFileSync(path.join(s.o.tasksDir, 'scan.json'), JSON.stringify(taskDef(s.f)));
  const service = V.startSchedulerService({ ...s.o, settings: V.schedulerServiceSettings(undefined) });
  if (service) await service.ready;
  assert.equal(service, null);
  assert.deepEqual([s.opened.length, s.built.length, s.timers.length, calls(s.f).length], [0, 0, 0, 0]);
});

test('Given a task whose slots fell due three times while the app was not running, when the app starts the scheduler, then the latest slot runs once, at once, and no other', LIMIT, async (t) => {
  const s = setup(t, {});
  const store = S.openSchedulerStore({ path: s.f.dbPath, hiveRoots: [s.f.hiveRoot] });
  store.putTask(taskDef(s.f), at(0, 6));
  store.close();
  fs.writeFileSync(path.join(s.o.tasksDir, 'scan.json'), JSON.stringify(taskDef(s.f)));
  const service = V.startSchedulerService({ ...s.o, now: () => at(3, 9) });
  if (service) await service.ready;
  t.after(() => service.stop(0));
  assert.deepEqual(calls(s.f).map((l) => l.split(' ')[1]), ['2026-11-23T07:19']);
  assert.equal(s.timers.length, 1);
  assert.equal(s.timers[0].ms, 60_000);
  await s.timers[0].fn();
  assert.equal(calls(s.f).length, 1, 'a later tick runs nothing more');
});

test('Given definitions in the task folder, when the scheduler starts, then each that imports is stored and one that does not is reported and left out', LIMIT, async (t) => {
  const s = setup(t, {});
  const good = taskDef(s.f);
  fs.writeFileSync(path.join(s.o.tasksDir, 'scan.json'), JSON.stringify(good));
  fs.writeFileSync(path.join(s.o.tasksDir, 'nocap.json'), JSON.stringify({ ...taskDef(s.f, { id: 'nocap' }), maxBudgetUsd: undefined }));
  fs.writeFileSync(path.join(s.o.tasksDir, 'notes.txt'), 'not a task');
  const service = V.startSchedulerService(s.o);
  if (service) await service.ready;
  t.after(() => service.stop(0));
  assert.deepEqual(s.opened[0].tasks().map((x) => x.def.id), ['daily-scan']);
  const refused = s.logged.filter((e) => e.kind === 'scheduler-task-refused');
  assert.equal(refused.length, 1);
  assert.match(refused[0].file, /nocap\.json$/);
  assert.match(refused[0].reason, /maxBudgetUsd/);
});

test('Given a ceiling in the setting, when a definition\'s cap is above it, then that task is refused', LIMIT, async (t) => {
  const s = setup(t, {});
  fs.writeFileSync(path.join(s.o.tasksDir, 'scan.json'), JSON.stringify(taskDef(s.f, { maxBudgetUsd: 9 })));
  const service = V.startSchedulerService({ ...s.o, settings: V.schedulerServiceSettings({ enabled: true, ceilingUsd: 5 }) });
  if (service) await service.ready;
  t.after(() => service.stop(0));
  assert.deepEqual(s.opened[0].tasks(), []);
  assert.match(s.logged.find((e) => e.kind === 'scheduler-task-refused').reason, /ceiling of 5/);
});

test('Given a task whose definition file has been removed, when the scheduler starts, then it no longer runs', LIMIT, async (t) => {
  const s = setup(t, {});
  const store = S.openSchedulerStore({ path: s.f.dbPath, hiveRoots: [s.f.hiveRoot] });
  store.putTask(taskDef(s.f), at(0, 6));
  store.close();
  const service = V.startSchedulerService(s.o);
  if (service) await service.ready;
  t.after(() => service.stop(0));
  assert.deepEqual(s.opened[0].tasks(), []);
  assert.equal(calls(s.f).length, 0);
});

test('Given one task\'s run still going when the timer fires, when it fires, then another task\'s due slot runs meanwhile and the first task is not started again', LIMIT, async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const started = [];
  const clock = { now: at(1, 7) };
  const s = setup(t, {});
  fs.writeFileSync(path.join(s.o.tasksDir, 'scan.json'), JSON.stringify(taskDef(s.f)));
  fs.writeFileSync(path.join(s.o.tasksDir, 'later.json'), JSON.stringify(taskDef(s.f, { id: 'later', schedule: { daily: '07:30' } })));
  const store = S.openSchedulerStore({ path: s.f.dbPath, hiveRoots: [s.f.hiveRoot] });
  store.putTask(taskDef(s.f), at(1, 6));
  store.putTask(taskDef(s.f, { id: 'later', schedule: { daily: '07:30' } }), at(1, 6));
  store.close();
  const service = V.startSchedulerService({ ...s.o, now: () => clock.now, runner: () => async (job) => {
    started.push(job.taskId);
    if (job.taskId === 'daily-scan') await gate;
    return { run: headlessRun(), done: true, doneReason: null };
  } });
  await service.ready;
  t.after(() => service.stop(0));
  clock.now = at(1, 7, 20);
  const first = s.timers[0].fn();
  await new Promise((r) => setTimeout(r, 50));
  clock.now = at(1, 7, 31);
  await s.timers[0].fn();
  assert.deepEqual(started, ['daily-scan', 'later'], 'the later task ran while the first was still going, and the first was not started twice');
  release();
  await first;
});

test('Given a state that lasts, when ticks go on, then it is logged when it starts and when it changes, not on every tick', LIMIT, async (t) => {
  const s = setup(t, {});
  fs.writeFileSync(path.join(s.o.tasksDir, 'scan.json'), JSON.stringify(taskDef(s.f)));
  const clock = { now: at(1, 7, 20) };
  const store = S.openSchedulerStore({ path: s.f.dbPath, hiveRoots: [s.f.hiveRoot] });
  store.putTask(taskDef(s.f), at(0, 6));
  // A clock that ran ahead claimed a slot a week out: reported on every tick until then.
  store.db.prepare(`INSERT INTO scheduler_runs (id, task_id, slot, slot_at, state, snapshot, claimed_at) VALUES ('r-ahead', 'daily-scan', '2026-11-28T07:19', ?, 'done', ?, 1)`).run(at(8, 7, 19), JSON.stringify(taskDef(s.f)));
  store.close();
  const service = V.startSchedulerService({ ...s.o, now: () => clock.now });
  await service.ready;
  t.after(() => service.stop(0));
  for (let i = 0; i < 5; i++) { clock.now += 60_000; await s.timers[0].fn(); }
  assert.equal(s.logged.filter((e) => e.kind === 'scheduler-tick').length, 1);
});

test('Given the scheduler stopped before its first tick, when it is stopped, then nothing runs and the store is closed', LIMIT, async (t) => {
  const s = setup(t, {});
  fs.writeFileSync(path.join(s.o.tasksDir, 'scan.json'), JSON.stringify(taskDef(s.f)));
  const store = S.openSchedulerStore({ path: s.f.dbPath, hiveRoots: [s.f.hiveRoot] });
  store.putTask(taskDef(s.f), at(0, 6));
  store.close();
  const service = V.startSchedulerService(s.o);
  await service.stop();
  await service.ready;
  assert.equal(calls(s.f).length, 0);
  assert.equal(s.opened[0].db.isOpen, false);
  assert.equal(s.timers.length, 0, 'no timer was set');
});

test('Given a task paused for unrecorded cost rows, when the scheduler ticks, then its paused tasks are reported after every tick, so the board can show them', LIMIT, async (t) => {
  const s = setup(t, {});
  fs.writeFileSync(path.join(s.o.tasksDir, 'scan.json'), JSON.stringify(taskDef(s.f)));
  const store = S.openSchedulerStore({ path: s.f.dbPath, hiveRoots: [s.f.hiveRoot] });
  store.putTask(taskDef(s.f), at(0, 6));
  store.close();
  fs.rmSync(s.f.ledger);
  fs.mkdirSync(s.f.ledger);
  const clock = { now: at(1, 7, 20) };
  const reports = [];
  const service = V.startSchedulerService({ ...s.o, now: () => clock.now, onPaused: (p) => reports.push(p.map((x) => [x.taskId, x.runs.length])) });
  await service.ready;
  t.after(() => service.stop(0));
  assert.deepEqual(reports, [[]]);
  clock.now = at(2, 7, 20);
  await s.timers[0].fn();
  assert.deepEqual(reports.at(-1), [['daily-scan', 2]]);
});

test('Given a core.db the store refuses, when the scheduler is started, then it does not throw: it reports why it did not start and returns nothing', LIMIT, async (t) => {
  const s = setup(t, {});
  const told = [];
  let service;
  assert.doesNotThrow(() => {
    service = V.startSchedulerService({ ...s.o, openStore: () => { throw Object.assign(new Error('core.db: its scheduler tables are at schema version 9, newer than version 3'), { name: 'CoreDbRefused' }); }, onNotStarted: (why) => told.push(why) });
  });
  assert.equal(service, null);
  assert.match(s.logged.find((e) => e.kind === 'scheduler-not-started').reason, /schema version 9/);
  assert.match(told[0], /schema version 9/);
  assert.equal(s.built.length, 0);
});

test('Given a scheduler whose runner cannot be built, when it starts, then it does not throw, and why it did not start is reported for the board as well as logged', LIMIT, async (t) => {
  const s = setup(t, {});
  const told = [];
  const service = V.startSchedulerService({ ...s.o, runner: () => { throw new Error('no seat settings folder is set'); }, onNotStarted: (why) => told.push(why) });
  await service.ready;
  assert.match(s.logged.find((e) => e.kind === 'scheduler-not-started').reason, /no seat settings folder/);
  assert.match(told[0] ?? '', /no seat settings folder/);
  await service.stop(0);
});

test('Given runs whose spend could not be known, when the scheduler ticks, then they are reported after every tick, for the board', LIMIT, async (t) => {
  const s = setup(t, {});
  fs.writeFileSync(path.join(s.o.tasksDir, 'scan.json'), JSON.stringify(taskDef(s.f)));
  const store = S.openSchedulerStore({ path: s.f.dbPath, hiveRoots: [s.f.hiveRoot] });
  store.putTask(taskDef(s.f), at(0, 6));
  store.db.prepare(`INSERT INTO scheduler_runs (id, task_id, slot, slot_at, state, snapshot, claimed_at, attempt, failure, lost_attempts, lost_reason) VALUES ('r-l', 'daily-scan', '2026-11-20T07:19', ?, 'failed', ?, 1, 1, 'x', 1, 'attempt 1: lost')`)
    .run(at(0, 7, 19), JSON.stringify(taskDef(s.f)));
  store.close();
  const reports = [];
  const service = V.startSchedulerService({ ...s.o, now: () => at(0, 8), onLost: (l) => reports.push(l) });
  await service.ready;
  t.after(() => service.stop(0));
  assert.deepEqual(reports.at(-1), [{ taskId: 'daily-scan', runId: 'r-l', reason: 'attempt 1: lost' }]);
});

test('Given a run whose CLI cannot be confirmed as running or gone, when the scheduler ticks, then what the scheduler reports as unconfirmed is passed on after every tick, for the board', LIMIT, async (t) => {
  const s = setup(t, {});
  const reports = [];
  const service = V.startSchedulerService({ ...s.o, now: () => at(0, 8), onUnconfirmed: (u) => reports.push(u) });
  await service.ready;
  t.after(() => service.stop(0));
  assert.deepEqual(reports.at(-1), [], 'told on every tick, so a run that is confirmed again leaves the board');
});

// A task paused by attempts whose spend could not be known stays paused (that spend can never be recorded) until the
// operator re-saves its definition file, which only they can write: a change of its content or of its time resets the
// count and lifts the pause, whether the app is running or closed when it is saved.
function lostTwice(s) {
  const store = S.openSchedulerStore({ path: s.f.dbPath, hiveRoots: [s.f.hiveRoot] });
  store.db.prepare(`INSERT INTO scheduler_runs (id, task_id, slot, slot_at, state, snapshot, claimed_at, attempt, failure, cost_state, lost_attempts, lost_reason) VALUES ('r-l', 'daily-scan', '2026-11-20T07:19', ?, 'failed', ?, 1, 2, 'x', 'none', 2, 'attempt 2: lost')`)
    .run(at(0, 7, 19), JSON.stringify(taskDef(s.f)));
  store.close();
}

test('Given a task paused by two lost attempts, when its definition file is re-saved while the app runs, then the count is reset, the pause lifts, and its next slot runs', LIMIT, async (t) => {
  const s = setup(t, {});
  const file = path.join(s.o.tasksDir, 'scan.json');
  fs.writeFileSync(file, JSON.stringify(taskDef(s.f)));
  const store = S.openSchedulerStore({ path: s.f.dbPath, hiveRoots: [s.f.hiveRoot] });
  store.putTask(taskDef(s.f), at(0, 6));
  store.close();
  lostTwice(s);
  const clock = { now: at(1, 7, 20) };
  const paused = [];
  const service = V.startSchedulerService({ ...s.o, now: () => clock.now, onPaused: (p) => paused.push(p) });
  await service.ready;
  t.after(() => service.stop(0));
  assert.equal(calls(s.f).length, 0, 'paused');
  assert.deepEqual(paused.at(-1).map((p) => [p.taskId, p.lost]), [['daily-scan', 2]]);
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
  await s.timers[0].fn();
  assert.equal(calls(s.f).length, 1, 'the pause lifted and the slot ran');
  assert.deepEqual(paused.at(-1), []);
});

test('Given a task paused by two lost attempts, when its definition file is re-saved while the app is closed, then the next start resets the count; a start without a re-save does not', LIMIT, async (t) => {
  const s = setup(t, {});
  const file = path.join(s.o.tasksDir, 'scan.json');
  fs.writeFileSync(file, JSON.stringify(taskDef(s.f)));
  const first = V.startSchedulerService({ ...s.o, now: () => at(0, 6) });
  await first.ready;
  await first.stop(0);
  lostTwice(s);
  const still = V.startSchedulerService({ ...s.o, now: () => at(1, 7, 20) });
  await still.ready;
  await still.stop(0);
  assert.equal(calls(s.f).length, 0, 'still paused without a re-save');
  fs.writeFileSync(file, JSON.stringify(taskDef(s.f, { prompt: 'Write today\'s scan, again.' })));
  const resumed = V.startSchedulerService({ ...s.o, now: () => at(1, 7, 21) });
  await resumed.ready;
  await resumed.stop(0);
  assert.equal(calls(s.f).length, 1, 'resumed by the re-saved definition');
});

test('Given a store that fails to close, when the service stops, then stop still resolves, and the failure is logged', LIMIT, async (t) => {
  const s = setup(t, {});
  const real = s.o.openStore;
  const service = V.startSchedulerService({ ...s.o, openStore: () => { const st = real(); const close = st.close.bind(st); let once = true; st.close = () => { close(); if (once) { once = false; throw new Error('close failed'); } }; return st; } });
  await service.ready;
  await service.stop(0);
  assert.match(s.logged.find((e) => e.kind === 'scheduler-store-close-failed')?.reason ?? '', /close failed/);
});

test('Given a run whose hook identity cannot be stored, when the service runs it, then that is logged', LIMIT, async (t) => {
  const s = setup(t, {});
  const store = S.openSchedulerStore({ path: s.f.dbPath, hiveRoots: [s.f.hiveRoot] });
  store.putTask(taskDef(s.f), at(0, 6));
  store.db.exec("CREATE TRIGGER no_hook BEFORE UPDATE OF hook_token ON scheduler_runs WHEN NEW.hook_token IS NOT NULL BEGIN SELECT RAISE(ABORT, 'database is locked'); END;");
  store.close();
  fs.writeFileSync(path.join(s.o.tasksDir, 'scan.json'), JSON.stringify(taskDef(s.f)));
  const runner = () => async (job) => {
    try { job.onHookIdentity({ token: 'q'.repeat(32), agentId: 'a', cwd: '/w' }); } catch { /* the runner starts the CLI without it */ }
    return { run: headlessRun(), done: true, doneReason: null };
  };
  const service = V.startSchedulerService({ ...s.o, runner, now: () => at(3, 9) });
  await service.ready;
  t.after(() => service.stop(0));
  assert.equal(s.logged.filter((e) => e.kind === 'scheduler-hook-identity-not-stored').length, 1);
});
