'use strict';
// The app starts its scheduler in the middle of starting the hive's services. Whatever goes wrong there (a core.db
// the store refuses, a private folder it cannot register, a hive with no seat), the scheduler is left off, the reason
// is logged and shown on the task board, and the app's start-up goes on: the function never throws.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { startScheduledRuns } = loadTs('src/main/scheduledRuns.ts');

function deps(t, more = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-sched-start-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const hiveRoot = path.join(base, 'hive');
  fs.mkdirSync(hiveRoot);
  const logged = [];
  const notStarted = [];
  return {
    logged, notStarted,
    d: {
      setting: { enabled: true },
      userData: path.join(base, 'app'),
      registerPrivateDir: () => {},
      hive: {
        root: () => hiveRoot,
        appendLog: (e) => logged.push(e),
        scheduledRunSeat: () => { throw new Error('no seat'); },
        setScheduledPaused: () => {},
        setScheduledLost: () => {},
        setScheduledUnconfirmed: () => {},
        holdScheduledToken: () => {},
        releaseScheduledToken: () => {},
        setSchedulerNotStarted: (why) => notStarted.push(why),
      },
      openStore: () => { throw new Error('core.db: its scheduler tables are at schema version 9, newer than version 3'); },
      ...more,
    },
  };
}

test('Given the setting on and a core.db the store refuses, when the app starts the scheduler, then it does not throw, the scheduler stays off, and the reason is logged and shown', (t) => {
  const { d, logged, notStarted } = deps(t);
  let service;
  assert.doesNotThrow(() => { service = startScheduledRuns(d); });
  assert.equal(service, null);
  assert.match(notStarted[0], /schema version 9/);
  assert.ok(logged.some((e) => e.kind === 'scheduler-not-started' && /schema version 9/.test(e.reason)));
});

test('Given the setting on and a tasks folder that cannot be registered as private, when the app starts the scheduler, then it does not throw and the reason is shown', (t) => {
  const { d, notStarted } = deps(t, { registerPrivateDir: () => { throw new Error('the scheduled tasks folder is inside an agent\'s write roots'); } });
  assert.doesNotThrow(() => startScheduledRuns(d));
  assert.match(notStarted[0], /write roots/);
});

test('Given the setting off, when the app starts the scheduler, then nothing is opened and nothing is shown', (t) => {
  let opened = 0;
  const { d, notStarted } = deps(t, { setting: undefined, openStore: () => { opened++; throw new Error('x'); } });
  assert.equal(startScheduledRuns(d), null);
  assert.equal(opened, 0);
  assert.deepEqual(notStarted, []);
});

test('Given the setting on, when the app starts the scheduler, then the run output folder is registered as private and made readable by its owner only', (t) => {
  const registered = [];
  const { d } = deps(t, { registerPrivateDir: (dir, what) => registered.push([dir, what]) });
  startScheduledRuns(d);
  const { runFilesDir } = loadTs('src/main/scheduledRuns.ts').scheduledRunsFolders(d.userData, d.hive.root());
  assert.ok(registered.some(([dir]) => dir === runFilesDir), 'registered as a private folder');
  assert.equal(fs.statSync(runFilesDir).mode & 0o777, 0o700);
});

test('Given the setting on, when the scheduler builds its runner, then the seat writes the CLI\'s output to files in the run output folder', async (t) => {
  const S = loadTs('src/core/scheduler/store.ts');
  const seats = [];
  const { d } = deps(t, {
    openStore: (root) => { const s = S.openSchedulerStore({ path: path.join(path.dirname(root), 'state', 'core.db'), hiveRoots: [root] }); t.after(() => s.close()); return s; },
    makeRunner: (seat) => { seats.push(seat); return async () => { throw new Error('not run'); }; },
  });
  d.hive.scheduledRunSeat = () => ({ hiveRoot: d.hive.root(), settingsDir: '/s' });
  const service = startScheduledRuns(d);
  await service.ready;
  await service.stop(0);
  const { runFilesDir } = loadTs('src/main/scheduledRuns.ts').scheduledRunsFolders(d.userData, d.hive.root());
  assert.equal(seats.length, 1);
  assert.equal(seats[0].outputDir, runFilesDir);
});

// Each hive keeps its runs' output in a folder of its own, so a run of one hive can never be recorded from another
// hive's files, even with the same task, slot and attempt (the run id is derived from those alone).
test('Given two hives with the same task and slot left running, when each starts its scheduler, then each reads only its own output folder, and one hive\'s complete result is never recorded as the other\'s', async (t) => {
  const S = loadTs('src/core/scheduler/store.ts');
  const { headlessOutputFiles } = loadTs('src/core/headlessSeat.ts');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-two-hives-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const userData = path.join(base, 'app');
  const def = (hive) => ({ id: 'daily-scan', agentId: 'a1', prompt: 'p', schedule: { daily: '07:19' }, model: 'm', maxBudgetUsd: 3, outputFile: path.join(hive, 'out.md'), cwd: hive, roots: [] });
  const hives = ['A', 'B'].map((n) => {
    const root = path.join(base, n);
    fs.mkdirSync(path.join(root, 'agents', 'a1', 'outbox'), { recursive: true });
    fs.writeFileSync(path.join(root, 'cost-ledger.jsonl'), '');
    const store = S.openSchedulerStore({ path: path.join(base, `${n}-state`, 'core.db'), hiveRoots: [root] });
    store.putTask(def(root), Date.now() - 86_400_000);
    store.db.prepare(`INSERT INTO scheduler_runs (id, task_id, slot, slot_at, state, snapshot, claimed_at, attempt, started_at, runner_pid, runner_pgid, runner_host)
      VALUES ('r-same', 'daily-scan', '2026-11-21T07:19', 1, 'running', ?, 1, 1, ?, 4194999, 4194999, 'h')`).run(JSON.stringify(def(root)), Date.now() - 60_000);
    store.close();
    return root;
  });
  const folders = hives.map((h) => loadTs('src/main/scheduledRuns.ts').scheduledRunsFolders(userData, h).runFilesDir);
  assert.notEqual(folders[0], folders[1]);
  const calls = { A: 0, B: 0 };
  const start = (root, n) => {
    const { d } = deps(t, {
      userData,
      openStore: (r) => S.openSchedulerStore({ path: path.join(base, `${n}-state`, 'core.db'), hiveRoots: [r] }),
      makeRunner: () => async () => { calls[n]++; throw new Error('no CLI here'); },
    });
    d.hive.root = () => root;
    d.hive.scheduledRunSeat = () => ({});
    return startScheduledRuns(d);
  };
  const a = start(hives[0], 'A');
  await a.ready;
  await a.stop(0);
  const files = headlessOutputFiles(folders[0], 'r-same.a1');
  fs.writeFileSync(files.stdout, `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'A', session_id: 's-A', total_cost_usd: 2.75 })}\n`);
  fs.writeFileSync(files.stderr, '');
  const b = start(hives[1], 'B');
  await b.ready;
  await b.stop(0);
  const check = S.openSchedulerStore({ path: path.join(base, 'B-state', 'core.db'), hiveRoots: [hives[1]] });
  t.after(() => check.close());
  const run = check.run('r-same');
  assert.notEqual(run.state, 'done', 'B did not take A\'s result');
  assert.equal(fs.readFileSync(path.join(hives[1], 'cost-ledger.jsonl'), 'utf8'), '', 'and wrote no cost row from it');
  assert.ok(fs.existsSync(files.stdout), 'A\'s file is untouched');
});

test('Given an output folder already there that others can read, or a link in its place, when the app starts the scheduler, then it does not start, and says why', (t) => {
  for (const spoil of [(dir) => { fs.mkdirSync(dir, { recursive: true }); fs.chmodSync(dir, 0o755); }, (dir, base) => { const real = path.join(base, 'real-out'); fs.mkdirSync(real, { mode: 0o700 }); fs.mkdirSync(path.dirname(dir), { recursive: true }); fs.symlinkSync(real, dir); }]) {
    const { d, notStarted } = deps(t);
    const { runFilesDir } = loadTs('src/main/scheduledRuns.ts').scheduledRunsFolders(d.userData, d.hive.root());
    spoil(runFilesDir, path.dirname(d.userData));
    assert.equal(startScheduledRuns(d), null);
    assert.match(notStarted[0] ?? '', /not a private folder/);
  }
});

test('Given a run left running with a stored hook token, when the app starts the scheduler, then the hive holds that token again at once, and lets go of it when recovery closes the attempt', async (t) => {
  const S = loadTs('src/core/scheduler/store.ts');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-hook-hold-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'hive');
  fs.mkdirSync(path.join(root, 'agents', 'a1', 'outbox'), { recursive: true });
  fs.writeFileSync(path.join(root, 'cost-ledger.jsonl'), '');
  const dbPath = path.join(base, 'state', 'core.db');
  const def = { id: 'daily-scan', agentId: 'a1', prompt: 'p', schedule: { daily: '07:19' }, model: 'm', maxBudgetUsd: 3, outputFile: path.join(root, 'out.md'), cwd: root, roots: [] };
  const seed = S.openSchedulerStore({ path: dbPath, hiveRoots: [root] });
  seed.putTask(def, Date.now() - 86_400_000);
  seed.db.prepare(`INSERT INTO scheduler_runs (id, task_id, slot, slot_at, state, snapshot, claimed_at, attempt, started_at, hook_token, hook_agent, hook_cwd)
    VALUES ('r-left', 'daily-scan', '2026-11-21T07:19', 1, 'running', ?, 1, 1, ?, ?, 'a1', ?)`).run(JSON.stringify(def), Date.now() - 60_000, 'k'.repeat(32), root);
  seed.close();
  const held = [];
  const released = [];
  const logged_ = deps(t, { openStore: (r) => S.openSchedulerStore({ path: dbPath, hiveRoots: [r] }), makeRunner: () => async () => { throw new Error('no CLI here'); } });
  const d = logged_.d;
  // The task's definition file, as the operator saved it: the service ticks only the tasks its folder holds.
  const tasksDir = path.join(d.userData, 'scheduled-tasks');
  fs.mkdirSync(tasksDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(tasksDir, 'scan.json'), JSON.stringify(def));
  d.hive.root = () => root;
  d.hive.scheduledRunSeat = () => ({});
  d.hive.holdScheduledToken = (h) => held.push(h);
  d.hive.releaseScheduledToken = (tk) => released.push(tk);
  const s = startScheduledRuns(d);
  t.after(() => s.stop(0));
  assert.deepEqual(held, [{ runId: 'r-left', token: 'k'.repeat(32), agentId: 'a1', cwd: root }], 'held before the start returns');
  await s.ready;
  await s.stop(0);
  assert.deepEqual(released, ['k'.repeat(32)], 'its CLI had gone: the attempt is closed and its token let go');
});
