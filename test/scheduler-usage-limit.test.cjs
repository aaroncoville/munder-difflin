'use strict';
// A run the CLI stopped because the account's usage limit was reached is not a failure of the task: it is started
// again, once, at the time the limit resets, under a run of its own (its own cost row and done mail). The CLI says
// when the limit resets in a rate_limit_event (status "rejected", resetsAt in epoch seconds), or in a result text of
// the form "...usage limit reached|<epoch seconds>". A limit whose reset time cannot be read fails the run, saying so,
// rather than retrying at a guess. Only the latest slot ever runs, so a re-queued run still waiting when the task's
// next slot falls due gives way to that slot.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const loadTs = require('./load-ts.cjs');
const { at, floor, taskDef, headlessRun, ledgerRows, calls } = require('./scheduler-fixtures.cjs');

const S = loadTs('src/core/scheduler/store.ts');
const { Scheduler, schedulerStatus } = loadTs('src/core/scheduler/scheduler.ts');
const { usageLimitStop } = loadTs('src/core/scheduler/usageLimit.ts');

const LIMIT = { timeout: 30_000 };

function open(t, f) {
  const store = S.openSchedulerStore({ path: f.dbPath, hiveRoots: [f.hiveRoot] });
  t.after(() => store.close());
  return store;
}

const limitEvent = (status, resetsAt) => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status, resetsAt, rateLimitType: 'five_hour' } });

/** A run the CLI ended because of a usage limit that resets at `resetMs`. */
function limited(resetMs, form = 'event') {
  const result = { type: 'result', subtype: 'error_during_execution', is_error: true, result: form === 'text' ? `Claude AI usage limit reached|${Math.floor(resetMs / 1000)}` : 'limit', total_cost_usd: 0.001 };
  const stdout = form === 'event' ? `${limitEvent('rejected', Math.floor(resetMs / 1000))}\n${JSON.stringify(result)}\n` : `${JSON.stringify(result)}\n`;
  return headlessRun(0.001, { ok: false, outcome: 'failed', subtype: 'error_during_execution', result: result.result, stdout });
}

/** A runner that returns each of `runs` in turn (then a successful run), recording each call. */
function sequence(f, runs) {
  const jobs = [];
  const runner = async (job) => {
    jobs.push(job);
    fs.appendFileSync(f.calls, `${job.runId} ${job.snapshot.prompt}\n`);
    return { run: runs.shift() ?? headlessRun(), done: true, doneReason: null };
  };
  return { runner, jobs };
}

test('Given a CLI that reports the limit it hit in a rate_limit_event, when the stop is read, then the reset time is the event\'s resetsAt', () => {
  const reset = at(1, 12);
  assert.deepEqual(usageLimitStop(limited(reset, 'event')), { resetAt: reset });
});

test('Given a CLI whose result says "usage limit reached|<epoch seconds>", when the stop is read, then the reset time is that time', () => {
  const reset = at(1, 12);
  assert.deepEqual(usageLimitStop(limited(reset, 'text')), { resetAt: reset });
});

test('Given a limit the CLI reports without a time it resets, when the stop is read, then it is a limit stop with no reset time', () => {
  const run = headlessRun(0, { ok: false, outcome: 'failed', result: 'Claude AI usage limit reached', stdout: `${JSON.stringify({ type: 'result', is_error: true, result: 'Claude AI usage limit reached' })}\n` });
  assert.deepEqual(usageLimitStop(run), { resetAt: null });
});

test('Given runs that were not stopped by a limit, when the stop is read, then there is none', () => {
  assert.equal(usageLimitStop(headlessRun()), null, 'a run that succeeded');
  const ok = headlessRun(0, { stdout: `${limitEvent('rejected', 1)}\n${JSON.stringify({ type: 'result', is_error: false })}\n` });
  assert.equal(usageLimitStop(ok), null, 'a run that succeeded after a limit warning');
  assert.equal(usageLimitStop(headlessRun(0, { ok: false, outcome: 'failed', result: 'boom', stdout: `${limitEvent('allowed_warning', 99)}\n` })), null, 'a warning is not a stop');
  assert.equal(usageLimitStop(headlessRun(0, { ok: false, outcome: 'budget-stop', subtype: 'error_max_budget_usd', stdout: '' })), null, 'a budget stop');
});

test('Given a failed run whose own text quotes the limit message, or a budget stop that mentions it, when the stop is read, then neither is a limit stop', () => {
  const quoted = headlessRun(0, { ok: false, outcome: 'failed', result: 'The log said "Claude AI usage limit reached|1795000000" earlier.', stdout: '' });
  assert.equal(usageLimitStop(quoted), null, 'a quotation inside other text');
  const ending = headlessRun(0, { ok: false, outcome: 'failed', result: 'The last line of the log was: Claude AI usage limit reached|1795000000', stdout: '' });
  assert.equal(usageLimitStop(ending), null, 'a quotation that ends the text');
  const budget = headlessRun(0, { ok: false, outcome: 'budget-stop', subtype: 'error_max_budget_usd', result: 'Claude AI usage limit reached|1795000000', stdout: '' });
  assert.equal(usageLimitStop(budget), null, 'a budget stop');
  const event = headlessRun(0, { ok: false, outcome: 'budget-stop', subtype: 'error_max_budget_usd', result: 'x', stdout: `${limitEvent('rejected', 1795000000)}\n` });
  assert.equal(usageLimitStop(event), null, 'a budget stop after a limit event');
});

test('Given a run stopped by a usage limit, when ticks go on, then it is re-queued as a run of its own that starts at the reset time and not before, and each run records its own cost', LIMIT, async (t) => {
  const f = floor(t);
  const store = open(t, f);
  store.putTask(taskDef(f), at(0, 6));
  const reset = at(1, 12);
  const { runner, jobs } = sequence(f, [limited(reset)]);
  let now = at(1, 7, 20);
  const s = new Scheduler({ store, hiveRoot: f.hiveRoot, runner, now: () => now });
  await s.tick();
  assert.equal(jobs.length, 1);
  let [first, again] = store.runs();
  assert.equal(first.state, 'failed');
  assert.match(first.failure, /usage limit/);
  assert.match(first.failure, new RegExp(again.id));
  assert.equal(again.state, 'claimed');
  assert.equal(again.notBefore, reset);
  assert.deepEqual(again.snapshot, first.snapshot, 'it runs the definition frozen for the slot');

  now = at(1, 11, 59);
  const waiting = await s.tick();
  assert.equal(jobs.length, 1, 'not started before the reset');
  assert.match(waiting.skipped[0].reason, /usage limit.*resets/);
  assert.deepEqual(schedulerStatus(store, { now }).openRuns.map((r) => [r.id, r.notBefore]), [[again.id, reset]]);

  now = at(1, 12, 1);
  await s.tick();
  assert.equal(jobs.length, 2, 'started once the limit has reset');
  [first, again] = store.runs();
  assert.equal(again.state, 'done');
  assert.deepEqual(ledgerRows(f).filter((r) => r.run_id).map((r) => r.run_id), [first.id, again.id], 'one cost row per run');
  await s.tick();
  assert.equal(calls(f).length, 2, 'and nothing runs again');
});

test('Given a re-queued run still waiting when the task\'s next slot falls due, when the scheduler ticks, then it gives way to that slot, which runs', LIMIT, async (t) => {
  const f = floor(t);
  const store = open(t, f);
  store.putTask(taskDef(f), at(0, 6));
  const { runner, jobs } = sequence(f, [limited(at(3, 0))]);
  let now = at(1, 7, 20);
  const s = new Scheduler({ store, hiveRoot: f.hiveRoot, runner, now: () => now });
  await s.tick();
  now = at(2, 7, 20);
  await s.tick();
  assert.equal(jobs.length, 2);
  const runs = store.runs();
  assert.deepEqual(runs.map((r) => r.state), ['failed', 'failed', 'done']);
  assert.match(runs[1].failure, /2026-11-22T07:19/);
  assert.equal(runs[2].slot, '2026-11-22T07:19');
});

test('Given a run stopped by a limit whose reset time cannot be read, when it ends, then it fails saying so and nothing is re-queued', LIMIT, async (t) => {
  const f = floor(t);
  const store = open(t, f);
  store.putTask(taskDef(f), at(0, 6));
  const noTime = headlessRun(0, { ok: false, outcome: 'failed', result: 'Claude AI usage limit reached', stdout: `${JSON.stringify({ type: 'result', is_error: true, result: 'Claude AI usage limit reached' })}\n` });
  const { runner } = sequence(f, [noTime]);
  const s = new Scheduler({ store, hiveRoot: f.hiveRoot, runner, now: () => at(1, 7, 20) });
  await s.tick();
  const runs = store.runs();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].state, 'failed');
  assert.match(runs[0].failure, /usage limit.*reset time could not be read/);
});

test('Given a limit whose reset time is not in the future when the run ends, when ticks go on, then the run fails as if no reset time were given, and nothing is re-queued', LIMIT, async (t) => {
  const f = floor(t);
  const store = open(t, f);
  store.putTask(taskDef(f), at(0, 6));
  const { runner, jobs } = sequence(f, [limited(at(1, 7)), limited(at(1, 7, 20))]);
  const s = new Scheduler({ store, hiveRoot: f.hiveRoot, runner, now: () => at(1, 7, 20) });
  for (let i = 0; i < 5; i++) await s.tick();
  assert.equal(jobs.length, 1, 'started once');
  const runs = store.runs();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].state, 'failed');
  assert.match(runs[0].failure, /usage limit.*reset time.*not in the future/);
});

test('Given a usage limit that stays on, when the scheduler ticks every minute for thirty minutes, then the slot is re-queued exactly once and nothing more starts until the next slot', LIMIT, async (t) => {
  const f = floor(t);
  const store = open(t, f);
  store.putTask(taskDef(f), at(1, 6));
  const clock = { now: at(1, 7, 20) };
  const jobs = [];
  const runner = async (job) => {
    jobs.push(job);
    return { run: limited(clock.now + 5 * 60_000), done: true, doneReason: null };
  };
  const s = new Scheduler({ store, hiveRoot: f.hiveRoot, runner, now: () => clock.now });
  for (let i = 0; i < 30; i++) {
    await s.tick();
    clock.now += 60_000;
  }
  assert.equal(jobs.length, 2, 'the slot\'s run and its one re-queue');
  const runs = store.runs();
  assert.deepEqual(runs.map((r) => r.state), ['failed', 'failed']);
  assert.match(runs[1].failure, /usage limit.*already re-queued once/);
  assert.equal(ledgerRows(f).filter((r) => r.run_id).length, 2, 'one cost row per launch');
  clock.now = at(2, 7, 20);
  await s.tick();
  assert.equal(jobs.length, 3, 'the next slot runs');
  assert.equal(jobs[2].slot, '2026-11-22T07:19');
});

test('Given a re-queued run whose reset time has passed while the app was closed past the task\'s next slot, when the scheduler starts, then only the newest slot runs', LIMIT, async (t) => {
  const f = floor(t);
  const store = open(t, f);
  store.putTask(taskDef(f), at(0, 6));
  const { runner, jobs } = sequence(f, [limited(at(1, 12))]);
  let now = at(1, 7, 20);
  const s = new Scheduler({ store, hiveRoot: f.hiveRoot, runner, now: () => now });
  await s.tick();
  now = at(2, 8, 30);
  const restarted = new Scheduler({ store, hiveRoot: f.hiveRoot, runner, now: () => now });
  await restarted.tick();
  now = at(2, 8, 31);
  await restarted.tick();
  assert.equal(jobs.length, 2, 'the first day\'s run, then only the second day\'s');
  assert.equal(jobs[1].slot, '2026-11-22T07:19');
  const runs = store.runs();
  assert.deepEqual(runs.map((r) => [r.slot, r.state]), [['2026-11-21T07:19', 'failed'], ['2026-11-21T07:19~limit1', 'failed'], ['2026-11-22T07:19', 'done']]);
  assert.match(runs[1].failure, /2026-11-22T07:19/);
});
