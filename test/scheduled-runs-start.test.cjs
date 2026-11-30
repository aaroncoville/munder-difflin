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
  const { runFilesDir } = loadTs('src/main/scheduledRuns.ts').scheduledRunsFolders(d.userData);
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
  const { runFilesDir } = loadTs('src/main/scheduledRuns.ts').scheduledRunsFolders(d.userData);
  assert.equal(seats.length, 1);
  assert.equal(seats[0].outputDir, runFilesDir);
});
