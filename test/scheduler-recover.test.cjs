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
  if (stdout !== undefined) { fs.writeFileSync(files.stdout, stdout); fs.writeFileSync(files.stderr, ''); }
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

test('Given a CLI still running at the next start past its time limit, when the scheduler starts, then it is stopped and the run fails as timed out, with no other attempt', LIMIT, async (t) => {
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } });
  const x = leftRunning(t, { stdout: '', pid: child.pid, startedAt: at(1, 7, 20), now: at(1, 9), timeoutMs: 30 * 60_000 });
  const r = await x.s.tick();
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(alive(child.pid), false, 'stopped');
  const [run] = x.store.runs();
  assert.equal(run.state, 'failed');
  assert.match(run.failure, /time limit.*while the app was closed/);
  await x.s.tick();
  assert.equal(x.calls.length, 0);
  assert.ok(r.ran.some((e) => e.runId === 'r-left' && e.state === 'failed'));
});

test('Given a CLI still running within its time limit, when the scheduler starts, then it is left running and waited for', LIMIT, async (t) => {
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } });
  const x = leftRunning(t, { stdout: '', pid: child.pid, startedAt: at(1, 8, 50), now: at(1, 9), timeoutMs: 30 * 60_000 });
  const r = await x.s.tick();
  assert.equal(alive(child.pid), true);
  assert.equal(x.store.runs()[0].state, 'running');
  assert.equal(r.skipped.length, 1);
});

test('Given a CLI still running at the next start whose output file has passed the bound, when the scheduler starts, then it is stopped and the run fails saying so', LIMIT, async (t) => {
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } });
  const x = leftRunning(t, { stdout: 'x'.repeat(2000), pid: child.pid, startedAt: at(1, 8, 50), now: at(1, 9), timeoutMs: 30 * 60_000 });
  const s = new Scheduler({ store: x.store, hiveRoot: x.f.hiveRoot, runFilesDir: path.dirname(x.files.stdout), maxOutputBytes: 1000, now: () => at(1, 9), processTable: async () => [], runner: async () => { throw new Error('no'); } });
  await s.tick();
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(alive(child.pid), false);
  assert.match(x.store.runs()[0].failure, /output bound/);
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
