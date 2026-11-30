'use strict';
// A scheduled run's CLI writes its output to files of its launch's own, so it can finish while the app is closed. At
// the next start, a run left "running" whose process has gone is read from those files: a complete result is judged
// (the done-check included), recorded once with its cost row and done mail, and never started again; output with no
// complete result means the CLI died, and the run counts as an interrupted attempt as before. A CLI still running at
// the next start past its time limit, or past the output bound, is stopped and the run fails, without another
// attempt. A quit no longer stops a run whose CLI has started: it is left running, to be read at the next start.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const { at, floor, taskDef, headlessRun, ledgerRows, mail } = require('./scheduler-fixtures.cjs');

const S = loadTs('src/core/scheduler/store.ts');
const { Scheduler } = loadTs('src/core/scheduler/scheduler.ts');
const { headlessOutputFiles } = loadTs('src/core/headlessSeat.ts');

const LIMIT = { timeout: 30_000 };
const GONE = 2 ** 22 + 4321; // a pid no process has
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const SUCCESS = { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's-r', total_cost_usd: 0.03, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: { 'claude-sonnet-x': { costUSD: 0.03 } } };

/** A floor with a run of the task left "running" by a scheduler that is gone, its attempt-1 output files written as
 *  `stdout`, and a scheduler over it whose runner records any call. */
function leftRunning(t, { stdout, pid = GONE, startedAt = at(1, 7, 20), now = at(1, 9), outputWritten = true, timeoutMs } = {}) {
  const f = floor(t);
  const runFilesDir = path.join(f.base, 'run-output');
  fs.mkdirSync(runFilesDir, { mode: 0o700 });
  const store = S.openSchedulerStore({ path: f.dbPath, hiveRoots: [f.hiveRoot] });
  t.after(() => store.close());
  const def = taskDef(f, timeoutMs ? { timeoutMs } : {});
  store.putTask(def, at(0, 6));
  store.db.prepare(`INSERT INTO scheduler_runs (id, task_id, slot, slot_at, state, snapshot, claimed_at, attempt, started_at, runner_pid, runner_pgid, runner_host)
    VALUES ('r-left', 'daily-scan', '2026-11-21T07:19', ?, 'running', ?, ?, 1, ?, ?, ?, 'h')`).run(at(1, 7, 19), JSON.stringify(def), at(1, 7, 20), startedAt, pid, pid);
  const files = headlessOutputFiles(runFilesDir, 'r-left.a1');
  if (stdout !== undefined) {
    fs.writeFileSync(files.stdout, stdout);
    fs.writeFileSync(files.stderr, '');
    // The CLI printed its result a minute after it started, within any limit a test sets.
    fs.utimesSync(files.stdout, new Date(startedAt + 60_000), new Date(startedAt + 60_000));
  }
  if (outputWritten) { fs.writeFileSync(def.outputFile, '# scan\n'); fs.utimesSync(def.outputFile, new Date(startedAt + 60_000), new Date(startedAt + 60_000)); }
  const calls = [];
  const s = new Scheduler({ store, hiveRoot: f.hiveRoot, runFilesDir, now: () => now, processTable: async () => [],
    runner: async (job) => { calls.push(job); return { run: headlessRun(), done: true, doneReason: null }; } });
  return { f, store, s, calls, files, def };
}

test('Given a run whose CLI finished while the app was closed, with a complete result in its output file, when the scheduler starts, then it is recorded once, done, with one cost row and one done mail, and never started again', LIMIT, async (t) => {
  const x = leftRunning(t, { stdout: `${JSON.stringify(SUCCESS)}\n` });
  await x.s.tick();
  await x.s.tick();
  assert.equal(x.calls.length, 0, 'no second attempt');
  const [run] = x.store.runs();
  assert.equal(run.state, 'done');
  assert.equal(run.attempt, 1);
  assert.deepEqual(ledgerRows(x.f).filter((r) => r.run_id === 'r-left').map((r) => r.usd), [0.03]);
  assert.equal(mail(x.f).filter((m) => m.act === 'done').length, 1);
  assert.equal(fs.existsSync(x.files.stdout), false, 'its output files are removed once it is recorded');
});

test('Given a run whose CLI finished while the app was closed with a failed result, when the scheduler starts, then it is recorded failed with its cost, not started again', LIMIT, async (t) => {
  const x = leftRunning(t, { stdout: `${JSON.stringify({ ...SUCCESS, is_error: true, subtype: 'error_during_execution' })}\n` });
  await x.s.tick();
  assert.equal(x.calls.length, 0);
  const [run] = x.store.runs();
  assert.equal(run.state, 'failed');
  assert.equal(ledgerRows(x.f).filter((r) => r.run_id === 'r-left').length, 1);
});

test('Given a run that finished with a success result but left no output file, when it is recovered, then it is not done, as the done-check says', LIMIT, async (t) => {
  const x = leftRunning(t, { stdout: `${JSON.stringify(SUCCESS)}\n`, outputWritten: false });
  await x.s.tick();
  assert.equal(x.calls.length, 0);
  const [run] = x.store.runs();
  assert.equal(run.state, 'done', 'the CLI succeeded');
  assert.equal(mail(x.f).filter((m) => m.act === 'done').length, 0, 'but no done mail: its output is not in place');
});

test('Given a run whose output holds no complete result, or no output file at all, when the scheduler starts, then the CLI died: the run counts as an interrupted attempt and is started again', LIMIT, async (t) => {
  for (const stdout of ['{"type":"result","subty', undefined]) {
    const x = leftRunning(t, { stdout });
    await x.s.tick();
    assert.equal(x.calls.length, 1, `attempt 2 for ${stdout === undefined ? 'no file' : 'a cut result'}`);
    assert.equal(x.calls[0].attempt, 2);
    assert.equal(fs.existsSync(x.files.stdout), false, 'the dead attempt\'s files are removed');
  }
});

test('Given the run\'s own CLI still running at the next start whose output file has passed the bound, when the scheduler starts, then it is stopped and the run fails saying so, its spend unknown', LIMIT, async (t) => {
  const marker = '--settings /x/launch-left.json ';
  const child = spawn('sh', ['-c', 'sleep 30', ...marker.trim().split(' ')], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } });
  await new Promise((r) => setTimeout(r, 100));
  const x = leftRunning(t, { stdout: 'x'.repeat(2000), pid: child.pid, startedAt: at(1, 8, 50), now: at(1, 9), timeoutMs: 30 * 60_000 });
  const { defaultStartTime } = loadTs('src/core/fileLock.ts');
  x.store.db.prepare('UPDATE scheduler_runs SET runner_started = ?, runner_marker = ? WHERE id = ?').run(defaultStartTime(child.pid, 2000), marker, 'r-left');
  const signalled = [];
  const s = new Scheduler({ store: x.store, hiveRoot: x.f.hiveRoot, runFilesDir: path.dirname(x.files.stdout), maxOutputBytes: 1000, now: () => at(1, 9), bootTime: () => 0,
    processTable: async () => [{ pid: child.pid, parentPid: 1, pgid: child.pid, commandLine: `sh -c sleep 30 ${marker}` }], kill: (pid, sig) => signalled.push([pid, sig]),
    runner: async () => { throw new Error('no'); } });
  await s.tick();
  assert.match(x.store.runs()[0].failure, /output bound/);
  assert.equal(x.store.runs()[0].lostAttempts, 1);
  assert.deepEqual(signalled, [[-child.pid, 'SIGKILL']], 'its own CLI is stopped');
});

test('Given a quit while a run\'s CLI is working, when the scheduler stops, then the CLI is left running, the run stays running, and the quit does not wait for it', LIMIT, async (t) => {
  const f = floor(t);
  const store = S.openSchedulerStore({ path: f.dbPath, hiveRoots: [f.hiveRoot] });
  t.after(() => store.close());
  store.putTask(taskDef(f), at(0, 6));
  const pids = [];
  t.after(() => { for (const p of pids) try { process.kill(-p, 'SIGKILL'); } catch { /* gone */ } });
  let started;
  const running = new Promise((r) => { started = r; });
  const s = new Scheduler({ store, hiveRoot: f.hiveRoot, now: () => at(1, 7, 20), processTable: async () => [], runner: async (job) => {
    job.onLaunch('--settings /x/launch-q.json ');
    const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    pids.push(child.pid);
    job.onProcess({ pid: child.pid, pgid: child.pid });
    started();
    await new Promise((r) => child.on('exit', r));
    return { run: headlessRun(0, { ok: false, outcome: 'failed', stdout: '' }), done: false, doneReason: 'x' };
  } });
  void s.tick();
  await running;
  const began = Date.now();
  const stopped = await s.stopForQuit({ waitMs: 5000 });
  assert.ok(Date.now() - began < 1000, 'the quit does not wait for a running CLI');
  assert.deepEqual(stopped, []);
  assert.equal(alive(pids[0]), true, 'the CLI goes on');
  assert.equal(store.runs()[0].state, 'running');
  assert.equal(store.runs()[0].runner.pid, pids[0]);
});

// --- Round 2: result first, strict identity, lost attempts, limits on finished runs, unreadable results ---------------

const { defaultStartTime } = loadTs('src/core/fileLock.ts');
const { schedulerStatus } = loadTs('src/core/scheduler/scheduler.ts');

/** A process in a group of its own whose command line holds `marker` as whole arguments, with its real start time. */
function cliWithMarker(t, marker) {
  const child = spawn('sh', ['-c', 'sleep 30', ...marker.trim().split(' ')], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } });
  return child;
}

/** leftRunning, with the runner's identity stored as given, a kill spy, and the scheduler's options open to `more`. */
function leftWith(t, opts, identity, more = {}) {
  const x = leftRunning(t, opts);
  x.store.db.prepare('UPDATE scheduler_runs SET runner_started = ?, runner_marker = ? WHERE id = ?').run(identity.started ?? null, identity.marker ?? null, 'r-left');
  const signalled = [];
  const s = new Scheduler({ store: x.store, hiveRoot: x.f.hiveRoot, runFilesDir: path.dirname(x.files.stdout), now: () => opts.now ?? at(1, 9),
    processTable: more.processTable ?? (async () => []), startTime: more.startTime, bootTime: more.bootTime, kill: (pid, sig) => signalled.push([pid, sig]),
    maxOutputBytes: more.maxOutputBytes,
    runner: async (job) => { x.calls.push(job); return { run: headlessRun(), done: true, doneReason: null }; } });
  return { ...x, s, signalled };
}

test('Given a run\'s pid taken by another program leading its own group, and a complete result in the run\'s file, when the scheduler starts, then the result is recorded once and nothing is signalled', LIMIT, async (t) => {
  const stranger = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-stranger.pid, 'SIGKILL'); } catch { /* gone */ } });
  const x = leftWith(t, { stdout: `${JSON.stringify(SUCCESS)}\n`, pid: stranger.pid, startedAt: at(1, 7, 20), now: at(1, 9), timeoutMs: 30 * 60_000 },
    { started: 'Sat Nov 21 07:20:00 2026', marker: '--settings /x/launch-left.json ' });
  await x.s.tick();
  assert.deepEqual(x.signalled, [], 'the stranger is not signalled');
  assert.equal(alive(stranger.pid), true);
  assert.equal(x.store.runs()[0].state, 'done');
  assert.equal(ledgerRows(x.f).filter((r) => r.run_id === 'r-left').length, 1);
  assert.equal(x.calls.length, 0);
});

test('Given a run\'s pid taken by another program and no result, when the scheduler starts, then the run is judged ended, nothing is signalled, and its second attempt starts', LIMIT, async (t) => {
  const stranger = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-stranger.pid, 'SIGKILL'); } catch { /* gone */ } });
  const x = leftWith(t, { pid: stranger.pid, startedAt: at(1, 7, 20), now: at(1, 9), timeoutMs: 30 * 60_000 },
    { started: 'Sat Nov 21 07:20:00 2026', marker: '--settings /x/launch-left.json ' });
  await x.s.tick();
  assert.deepEqual(x.signalled, []);
  assert.equal(alive(stranger.pid), true);
  assert.equal(x.calls.length, 1);
  assert.equal(x.calls[0].attempt, 2);
});

test('Given a run\'s own CLI still running, identified by pid, start time and launch marker, when the scheduler starts, then it is waited for; past its time limit it is stopped; and after a reboot since the run began it is never taken for the run\'s CLI', LIMIT, async (t) => {
  const marker = '--settings /x/launch-left.json ';
  const cli = cliWithMarker(t, marker);
  await new Promise((r) => setTimeout(r, 100));
  const started = defaultStartTime(cli.pid, 2000);
  const table = async () => [{ pid: cli.pid, parentPid: 1, pgid: cli.pid, commandLine: `sh -c sleep 30 ${marker}` }];
  const within = leftWith(t, { pid: cli.pid, startedAt: at(1, 8, 50), now: at(1, 9), timeoutMs: 30 * 60_000 }, { started, marker }, { processTable: table, bootTime: () => 0 });
  const r = await within.s.tick();
  assert.equal(r.skipped.length, 1, 'waited for');
  assert.deepEqual(within.signalled, []);
  const over = leftWith(t, { pid: cli.pid, startedAt: at(1, 7, 20), now: at(1, 9), timeoutMs: 30 * 60_000 }, { started, marker }, { processTable: table, bootTime: () => 0 });
  await over.s.tick();
  assert.deepEqual(over.signalled, [[-cli.pid, 'SIGKILL']], 'its own group is stopped');
  assert.match(over.store.runs()[0].failure, /time limit/);
  const rebooted = leftWith(t, { pid: cli.pid, startedAt: at(1, 8, 50), now: at(1, 9), timeoutMs: 30 * 60_000 }, { started, marker }, { processTable: table, bootTime: () => Date.now() + 60_000 });
  await rebooted.s.tick();
  assert.deepEqual(rebooted.signalled, [], 'after a reboot it is not the run\'s CLI');
  assert.equal(rebooted.calls.length, 1, 'the run is judged ended');
  const noMarker = leftWith(t, { pid: cli.pid, startedAt: at(1, 7, 20), now: at(1, 9), timeoutMs: 30 * 60_000 }, { started, marker: '--settings /x/launch-other.json ' }, { processTable: table, bootTime: () => 0 });
  await noMarker.s.tick();
  assert.deepEqual(noMarker.signalled, [], 'a command line without this run\'s marker is not its CLI');
  const otherStart = leftWith(t, { pid: cli.pid, startedAt: at(1, 7, 20), now: at(1, 9), timeoutMs: 30 * 60_000 }, { started: 'ps:Sat Nov 21 07:20:00 2026', marker }, { processTable: table, bootTime: () => 0 });
  await otherStart.s.tick();
  assert.deepEqual(otherStart.signalled, [], 'a process with another start time is not its CLI, whatever its command line says');
});

test('Given a CLI that died while the app was closed, with no result, when the scheduler starts, then the attempt is recorded as ended unrecorded, god is told once, it counts toward the pause, and the second attempt runs', LIMIT, async (t) => {
  const x = leftWith(t, { stdout: '' }, { started: 'x', marker: '--settings /x/launch-left.json ' });
  await x.s.tick();
  assert.equal(x.calls.length, 1, 'attempt 2');
  const [run] = x.store.runs();
  assert.equal(run.lostAttempts, 1);
  assert.match(run.lostReason, /ended while the app was closed.*spend is unknown/);
  const told = mail(x.f).filter((m) => /spend unknown/i.test(m.subject));
  assert.equal(told.length, 1);
  await x.s.tick();
  assert.equal(mail(x.f).filter((m) => /spend unknown/i.test(m.subject)).length, 1, 'once');
  assert.deepEqual(schedulerStatus(x.store, { now: at(1, 9) }).lostSpend.map((l) => [l.taskId, l.runId]), [['daily-scan', 'r-left']]);
});

test('Given two attempts lost while the app was closed, when the task\'s next slot is due, then the task is paused', LIMIT, async (t) => {
  const x = leftWith(t, { stdout: '' }, { started: 'x', marker: '--settings /x/launch-left.json ' });
  x.store.db.prepare('UPDATE scheduler_runs SET lost_attempts = 1 WHERE id = ?').run('r-left');
  const r = await x.s.tick();
  assert.equal(x.store.runs()[0].lostAttempts, 2);
  assert.equal(r.paused.length, 1);
  assert.equal(x.calls.length, 0, 'no further attempt while paused');
  const told = mail(x.f).filter((m) => m.to === 'god' && /paused/.test(m.subject));
  assert.equal(told.length, 1);
  assert.match(told[0].body, /2 runs ended with unknown spend; re-save the task's definition file to resume/);
  assert.doesNotMatch(told[0].body, /goes on by itself|cost rows could not be written/, 'nothing here clears by itself');
});

test('Given a complete result that finished past the run\'s time limit, when it is recovered, then the run fails as past its limit, its cost is recorded from the result, and no done mail is sent', LIMIT, async (t) => {
  const x = leftWith(t, { stdout: `${JSON.stringify(SUCCESS)}\n`, startedAt: at(1, 7, 20), now: at(1, 9), timeoutMs: 60_000 }, { started: 'x', marker: 'm ' });
  fs.utimesSync(x.files.stdout, new Date(at(1, 8, 50)), new Date(at(1, 8, 50)));
  await x.s.tick();
  const [run] = x.store.runs();
  assert.equal(run.state, 'failed');
  assert.match(run.failure, /went past its time limit while the app was closed/);
  assert.deepEqual(ledgerRows(x.f).filter((r) => r.run_id === 'r-left').map((r) => r.usd), [0.03], 'the spend is real and known');
  assert.equal(mail(x.f).filter((m) => m.act === 'done').length, 0);
  assert.equal(x.calls.length, 0);
});

test('Given a result file past the output bound, when it is recovered, then the run fails with its cost recorded when the result line can be read, and with its spend unknown and counted when it cannot', LIMIT, async (t) => {
  const tail = leftWith(t, { stdout: `${'x'.repeat(3000)}\n${JSON.stringify(SUCCESS)}\n` }, { started: 'x', marker: 'm ' }, { maxOutputBytes: 1000 });
  await tail.s.tick();
  assert.match(tail.store.runs()[0].failure, /output bound/);
  assert.equal(ledgerRows(tail.f).filter((r) => r.run_id === 'r-left').length, 1, 'cost from the result line');
  const none = leftWith(t, { stdout: 'x'.repeat(3000) }, { started: 'x', marker: 'm ' }, { maxOutputBytes: 1000 });
  await none.s.tick();
  const [run] = none.store.runs();
  assert.match(run.failure, /output bound/);
  assert.equal(run.lostAttempts, 1, 'spend unknown, counted');
  assert.equal(none.calls.length, 0);
  assert.ok(fs.existsSync(none.files.stdout), 'the evidence is kept');
});

test('Given a complete result the scheduler cannot read, when the run is recovered, then its files are kept, the run fails as unreadable with its spend unknown and counted, and no second attempt starts', LIMIT, async (t) => {
  const x = leftWith(t, { stdout: `${JSON.stringify(SUCCESS)}\n` }, { started: 'x', marker: 'm ' });
  fs.chmodSync(x.files.stdout, 0o000);
  t.after(() => { try { fs.chmodSync(x.files.stdout, 0o600); } catch { /* gone */ } });
  await x.s.tick();
  assert.equal(x.calls.length, 0, 'no attempt 2');
  const [run] = x.store.runs();
  assert.equal(run.state, 'failed');
  assert.match(run.failure, /result.*could not be read/);
  assert.equal(run.lostAttempts, 1);
  assert.ok(fs.existsSync(x.files.stdout), 'the evidence is kept');
  assert.deepEqual(schedulerStatus(x.store, { now: at(1, 9) }).lostSpend.map((l) => l.runId), ['r-left']);
});

// Whether a run's CLI is still its own has three answers: proven its own (waited for, and the only process ever
// signalled), proven gone or another process (the attempt is lost and may be started again), and cannot tell (a read
// failed or timed out, or the start time was never recorded). Cannot tell waits: nothing is signalled and nothing is
// started, and a wait that lasts is said on the board and to god once.
const LIVE_PID = 2 ** 22 + 77;
const LIVE_MARK = '--settings /x/launch-left.json ';
const LIVE_START = 'ps:Sat Nov 21 08:50:00 2026';
const liveTable = async () => [{ pid: LIVE_PID, parentPid: 1, pgid: LIVE_PID, commandLine: `claude -p x ${LIVE_MARK}--foo` }];
const unsure = (t, identity, more, opts = {}) => leftWith(t, { pid: LIVE_PID, startedAt: at(1, 8, 50), now: at(1, 9), timeoutMs: 30 * 60_000, ...opts },
  { started: LIVE_START, marker: LIVE_MARK, ...identity }, { processTable: liveTable, startTime: () => LIVE_START, bootTime: () => 0, ...more });

for (const [name, identity, more] of [
  ['the start-time read gives nothing at this start', {}, { startTime: () => null }],
  ['the process table cannot be read at this start', {}, { processTable: async () => { throw new Error('ps timed out'); } }],
  ['its start time was never recorded', { started: null }, {}],
]) {
  test(`Given a run's CLI listed as running whose identity cannot be told because ${name}, when the scheduler starts, then the run waits: no second attempt, nothing signalled, no attempt counted lost`, LIMIT, async (t) => {
    const x = unsure(t, identity, more);
    const r = await x.s.tick();
    assert.equal(x.calls.length, 0, 'no second attempt beside a CLI that may be alive');
    assert.deepEqual(x.signalled, []);
    const [run] = x.store.runs();
    assert.equal(run.state, 'running');
    assert.equal(run.attempt, 1);
    assert.equal(run.lostAttempts ?? 0, 0);
    assert.match(r.skipped.map((s) => s.reason).join('\n'), /cannot be confirmed/);
  });
}

test('Given a run\'s recorded CLI pid that the process table no longer lists, when the scheduler starts, then it is proven gone: the attempt is lost and the second attempt starts', LIMIT, async (t) => {
  const x = unsure(t, {}, { processTable: async () => [] });
  await x.s.tick();
  assert.equal(x.calls.length, 1);
  assert.equal(x.calls[0].attempt, 2);
  assert.deepEqual(x.signalled, []);
});

test('Given a run whose CLI cannot be told for ten minutes, when the scheduler keeps ticking, then the run is reported as unconfirmed and god is told once, and it is never started again', LIMIT, async (t) => {
  let now = at(1, 9);
  const x = unsure(t, {}, { startTime: () => null });
  const s = new Scheduler({ store: x.store, hiveRoot: x.f.hiveRoot, runFilesDir: path.dirname(x.files.stdout), now: () => now, processTable: liveTable, startTime: () => null, bootTime: () => 0,
    kill: (pid, sig) => x.signalled.push([pid, sig]), runner: async (job) => { x.calls.push(job); return { run: headlessRun(), done: true, doneReason: null }; } });
  const told = () => mail(x.f).filter((m) => m.to === 'god' && /cannot be confirmed/.test(m.subject));
  assert.deepEqual((await s.tick()).unconfirmed, []);
  now = at(1, 9, 9);
  assert.deepEqual((await s.tick()).unconfirmed, [], 'not before ten minutes');
  assert.equal(told().length, 0);
  now = at(1, 9, 10);
  const r = await s.tick();
  assert.deepEqual(r.unconfirmed.map((u) => [u.taskId, u.runId, u.since]), [['daily-scan', 'r-left', at(1, 9)]]);
  now = at(1, 9, 30);
  assert.equal((await s.tick()).unconfirmed.length, 1);
  assert.equal(told().length, 1, 'god is told once');
  assert.equal(x.calls.length, 0);
  assert.deepEqual(x.signalled, []);
});

test('Given a run whose own CLI printed a complete result but is still running, when the scheduler starts, then the result is recorded once and its proven CLI is stopped', LIMIT, async (t) => {
  const x = unsure(t, {}, {}, { stdout: `${JSON.stringify(SUCCESS)}\n` });
  await x.s.tick();
  assert.equal(x.store.runs()[0].state, 'done');
  assert.equal(x.calls.length, 0);
  assert.deepEqual(x.signalled, [[-LIVE_PID, 'SIGKILL']]);
});

test('Given a CLI whose start time cannot be read when it is launched, when the read answers on a later try, then its start time is recorded', LIMIT, async (t) => {
  const f = floor(t);
  const store = S.openSchedulerStore({ path: f.dbPath, hiveRoots: [f.hiveRoot] });
  t.after(() => store.close());
  store.putTask(taskDef(f), at(0, 6));
  let reads = 0;
  let release;
  const held = new Promise((r) => { release = r; });
  const s = new Scheduler({ store, hiveRoot: f.hiveRoot, now: () => at(1, 9), processTable: async () => [], startTime: () => (++reads < 3 ? null : LIVE_START),
    runner: async (job) => { job.onProcess({ pid: LIVE_PID, pgid: LIVE_PID }); await held; return { run: headlessRun(), done: true, doneReason: null }; } });
  const ticking = s.tick();
  t.after(async () => { release(); await ticking; });
  for (let i = 0; i < 60 && store.runs()[0]?.runner?.started !== LIVE_START; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(store.runs()[0].runner?.started, LIVE_START);
});

test('Given a live CLI with its pid and marker recorded but its start time not (the app stopped between the two writes), and no result, when the scheduler starts, then the run waits and its runner is not called', LIMIT, async (t) => {
  const marker = '--settings /x/launch-left.json ';
  const cli = cliWithMarker(t, marker);
  await new Promise((r) => setTimeout(r, 100));
  const x = leftWith(t, { pid: cli.pid, startedAt: at(1, 8, 50), now: at(1, 9), timeoutMs: 30 * 60_000 }, { started: null, marker },
    { processTable: async () => [{ pid: cli.pid, parentPid: 1, pgid: cli.pid, commandLine: `sh -c sleep 30 ${marker}` }], bootTime: () => 0 });
  await x.s.tick();
  assert.equal(x.calls.length, 0, 'no second attempt beside the first CLI');
  assert.deepEqual(x.signalled, []);
  assert.equal(alive(cli.pid), true);
  assert.equal(x.store.runs()[0].lostAttempts ?? 0, 0);
});

// The output bound covers stderr as it covers stdout, in recovery exactly as while the app watches: either file past
// the bound, or a stderr that cannot be read for a reason other than not being there, fails the run (its cost recorded
// when the stdout result gives it, no done mail, no retry) and keeps the files to show why.
test('Given a complete success result on stdout but stderr past the output bound, when it is recovered, then the run fails for the bound with its cost recorded, no done mail, and the files kept', LIMIT, async (t) => {
  const x = leftWith(t, { stdout: `${JSON.stringify(SUCCESS)}\n` }, { started: 'x', marker: 'm ' }, { maxOutputBytes: 1000 });
  fs.writeFileSync(x.files.stderr, 'e'.repeat(3000));
  await x.s.tick();
  const [run] = x.store.runs();
  assert.equal(run.state, 'failed');
  assert.match(run.failure, /stderr passed the output bound/);
  assert.equal(ledgerRows(x.f).filter((r) => r.run_id === 'r-left').length, 1, 'cost from the stdout result');
  assert.equal(mail(x.f).filter((m) => m.act === 'done').length, 0);
  assert.equal(x.calls.length, 0);
  assert.ok(fs.existsSync(x.files.stderr) && fs.existsSync(x.files.stdout), 'the evidence is kept');
});

test('Given a complete success result on stdout but a stderr that cannot be read, when it is recovered, then the run fails saying so with its cost recorded, no done mail, and the files kept', LIMIT, async (t) => {
  const x = leftWith(t, { stdout: `${JSON.stringify(SUCCESS)}\n` }, { started: 'x', marker: 'm ' });
  fs.chmodSync(x.files.stderr, 0o000);
  t.after(() => { try { fs.chmodSync(x.files.stderr, 0o600); } catch { /* gone */ } });
  await x.s.tick();
  const [run] = x.store.runs();
  assert.equal(run.state, 'failed');
  assert.match(run.failure, /stderr could not be read/);
  assert.equal(ledgerRows(x.f).filter((r) => r.run_id === 'r-left').length, 1);
  assert.equal(mail(x.f).filter((m) => m.act === 'done').length, 0);
  assert.equal(x.calls.length, 0);
  assert.ok(fs.existsSync(x.files.stdout), 'the evidence is kept');
});

test('Given a stdout result past the output bound, when it is recovered, then its files are kept', LIMIT, async (t) => {
  const x = leftWith(t, { stdout: `${'x'.repeat(3000)}\n${JSON.stringify(SUCCESS)}\n` }, { started: 'x', marker: 'm ' }, { maxOutputBytes: 1000 });
  await x.s.tick();
  assert.match(x.store.runs()[0].failure, /output bound/);
  assert.ok(fs.existsSync(x.files.stdout));
});
