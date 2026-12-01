'use strict';
/**
 * A scheduled run's hook identity survives an app restart. A quit leaves a launched CLI running, and that CLI keeps
 * the hive socket, its agent's id and its spawn token. A restarted app used to hold no such token, so the survivor's
 * hook calls were taken for the agent's interactive seat: the seat's recorded session became the run's, its queued
 * steering was handed to the run, and the run's own writes were refused. Each run's token is now stored with the run
 * in the scheduler's private store. At start, before the hook server accepts calls, every run still running has its
 * token held again as a scheduled run's. A token is released, and its stored copy cleared, when the attempt it was
 * issued for is over: the runner returns, or recovery records the run or counts the attempt lost.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');
const { at, floor, taskDef, headlessRun, AGENT } = require('./scheduler-fixtures.cjs');
const { codexTestBase, jailHome, removeDir } = require('./codex-test-home.cjs');
const { withSeatSettings } = require('./seat-settings-dir.cjs');
const { allCommitsIdle } = loadTs('src/core/hiveCommit.ts');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const S = loadTs('src/core/scheduler/store.ts');
const V = loadTs('src/core/scheduler/service.ts');
const { Scheduler } = loadTs('src/core/scheduler/scheduler.ts');
const R = loadTs('src/core/scheduler/headlessRunner.ts');
const { headlessOutputFiles } = loadTs('src/core/headlessSeat.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const { seatGate } = loadTs('src/core/writeRoots.ts');
const { ControlRegistry } = loadTs('src/core/control.ts');
const { HeavyJobLock } = loadTs('src/core/heavyJob.ts');

const LIMIT = { timeout: 30_000 };
const SUCCESS = { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's-r', total_cost_usd: 0.03, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: { 'claude-sonnet-x': { costUSD: 0.03 } } };

/** A run row as a scheduler leaves it, with a hook identity stored on it. */
function runRow(store, def, id, state, hook) {
  store.db.prepare(`INSERT INTO scheduler_runs (id, task_id, slot, slot_at, state, snapshot, claimed_at, attempt, started_at, hook_token, hook_agent, hook_cwd)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`).run(id, def.id, `slot-${id}`, at(1, 7, 19), state, JSON.stringify(def), at(1, 7, 20), at(1, 7, 20),
    hook ? hook.token : null, hook ? hook.agentId : null, hook ? hook.cwd : null);
}

test('the store lists the hook identities of runs still running, and no closed run\'s', LIMIT, (t) => {
  const f = floor(t);
  const store = S.openSchedulerStore({ path: f.dbPath, hiveRoots: [f.hiveRoot] });
  t.after(() => store.close());
  const def = taskDef(f);
  store.putTask(def, at(0, 6));
  runRow(store, def, 'r-live', 'running', { token: 'a'.repeat(32), agentId: AGENT, cwd: f.work });
  runRow(store, def, 'r-done', 'done', { token: 'b'.repeat(32), agentId: AGENT, cwd: f.work });
  runRow(store, def, 'r-none', 'running', null);
  assert.deepEqual(store.heldHookIdentities(), [{ runId: 'r-live', token: 'a'.repeat(32), agentId: AGENT, cwd: f.work }]);
});

test('the service holds those tokens again as it starts, before it returns its handle', LIMIT, async (t) => {
  const f = floor(t);
  const seed = S.openSchedulerStore({ path: f.dbPath, hiveRoots: [f.hiveRoot] });
  const def = taskDef(f);
  seed.putTask(def, at(0, 6));
  runRow(seed, def, 'r-live', 'running', { token: 'a'.repeat(32), agentId: AGENT, cwd: f.work });
  runRow(seed, def, 'r-done', 'failed', { token: 'b'.repeat(32), agentId: AGENT, cwd: f.work });
  seed.close();
  const held = [];
  const tasksDir = path.join(f.base, 'tasks');
  fs.mkdirSync(tasksDir);
  const service = V.startSchedulerService({
    settings: { enabled: true }, hiveRoot: () => f.hiveRoot, tasksDir, settingsDir: path.join(f.base, 'seat-settings'),
    openStore: () => S.openSchedulerStore({ path: f.dbPath, hiveRoots: [f.hiveRoot] }),
    runner: () => async () => { throw new Error('not run'); }, now: () => at(1, 7, 21), tickMs: 60_000,
    setInterval: () => 1, clearInterval: () => {}, processTable: async () => [], log: () => {},
    holdHookToken: (h) => held.push(h.token),
  });
  assert.deepEqual(held, ['a'.repeat(32)], 'held synchronously, before any hook call can be taken');
  await service.ready;
  await service.stop(0);
});

async function hiveFloor(t) {
  const base = codexTestBase(t, 'mdhr-');
  jailHome(t, base);
  const harness = path.join(base, 'h');
  const work = path.join(base, 'work');
  for (const d of [harness, work]) fs.mkdirSync(d, { recursive: true });
  const runtime = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mdhr-rt-')));
  t.after(async () => { await allCommitsIdle(); removeDir(runtime); });
  const app = () => {
    const hive = withSeatSettings(new HiveManager(() => harness));
    hive.setHookRuntime(runtime);
    hive.ensureHive();
    const control = new ControlRegistry();
    const events = [];
    const sent = [];
    const server = new HookServer(hive, () => ({ send: (...a) => sent.push(a) }), () => ({ notifications: false, scopedRoots: true }), control, undefined,
      () => 'Standing goal text', (agentId, event) => events.push([agentId, event]));
    server.setWriteGate((seat, token) => seatGate(hive.root(), seat, token, (tk) => hive.spawnPolicy(tk), () => undefined));
    const lock = new HeavyJobLock({ limit: () => 1 });
    server.setHeavyLock(lock);
    return { hive, control, server, events, sent, lock };
  };
  const first = app();
  await first.hive.ensureAgent({ id: 'jim', name: 'Jim', provider: 'claude', cwd: work });
  return { work, first, app };
}

const denied = (r) => r?.hookSpecificOutput?.permissionDecision === 'deny';

test('after a restart, a surviving run whose token is held again is a scheduled run: the seat is untouched and its own writes are allowed', LIMIT, async (t) => {
  const f = await hiveFloor(t);
  const id = f.first.hive.scheduledHookIdentity({ agentId: 'jim', cwd: f.work, runId: 'r-1' });
  const token = id.token;
  // The app quits with the run's CLI still going; a second app starts on the same hive folder.
  const second = f.app();
  second.hive.recordSession('jim', 's-interactive');
  second.control.steer('jim', 'operator note');
  second.hive.pendingMail.delivered('jim', 'god');
  second.hive.holdScheduledToken({ runId: 'r-1', token, agentId: 'jim', cwd: f.work });
  const frame = (event, more = {}) => second.server.handle({ hive_seat_id: 'jim', agent_id: 'jim', cwd: f.work, session_id: 's-sched', hook_event_name: event, hive_spawn: token, ...more });
  const answers = [];
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Notification', 'Stop']) answers.push(await frame(ev, { tool_name: 'Read', tool_input: {} }));
  assert.equal(second.hive.lastSession('jim'), 's-interactive', 'the seat resumes its own session');
  assert.ok(answers.every((a) => !a?.hookSpecificOutput?.additionalContext), 'no goal, steer or mail line handed to the run');
  assert.equal(second.control.takeSteer('jim'), 'operator note', 'its steering is still queued for it');
  assert.ok(second.hive.takeMailLine('jim'), 'its mail line is still there for it');
  assert.deepEqual(second.events, [], 'no card or wake events');
  assert.deepEqual(second.sent, [], 'nothing sent to the window');
  assert.equal(denied(await frame('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 'u1' })), false);
  assert.match(second.lock.snapshot()[0].agentId, /^jim~scheduled-[0-9a-f]{8}$/, 'a heavy-job holder of its own');
  await frame('Stop');
  assert.equal(denied(await frame('PreToolUse', { tool_name: 'Write', tool_input: { file_path: path.join(f.work, 'out.md'), content: 'x' } })), false, 'its own write');
  assert.ok(denied(await frame('PreToolUse', { tool_name: 'Write', tool_input: { file_path: path.join(second.hive.root(), 'agents', 'pam', 'x'), content: 'x' } })), 'still held to its roots');
  const forged = await second.server.handle({ hive_seat_id: 'jim', agent_id: 'jim', cwd: f.work, session_id: 's', hook_event_name: 'PreToolUse', hive_spawn: 'f'.repeat(32), tool_name: 'Write', tool_input: { file_path: path.join(f.work, 'out.md'), content: 'x' } });
  assert.ok(denied(forged), 'a made-up token is still refused');
  second.hive.releaseScheduledToken(token);
  assert.equal(second.hive.spawnPolicy(token), undefined, 'released when the run is closed');
});

test('a token not held again after a restart (its run closed) gets the seat\'s handling, as any unknown token', LIMIT, async (t) => {
  const f = await hiveFloor(t);
  const token = f.first.hive.scheduledHookIdentity({ agentId: 'jim', cwd: f.work, runId: 'r-1' }).token;
  const second = f.app();
  assert.equal(second.hive.spawnPolicy(token), undefined);
  assert.ok(denied(await second.server.handle({ hive_seat_id: 'jim', agent_id: 'jim', cwd: f.work, session_id: 's', hook_event_name: 'PreToolUse', hive_spawn: token, tool_name: 'Write', tool_input: { file_path: path.join(f.work, 'out.md'), content: 'x' } })));
});

/** A scheduler over one task whose runner reports a hook identity, with the releases it is told of. */
function scheduled(t, runner) {
  const f = floor(t);
  const store = S.openSchedulerStore({ path: f.dbPath, hiveRoots: [f.hiveRoot] });
  t.after(() => store.close());
  const def = taskDef(f);
  store.putTask(def, at(0, 6));
  const released = [];
  const runFilesDir = path.join(f.base, 'run-output');
  fs.mkdirSync(runFilesDir, { mode: 0o700 });
  const s = new Scheduler({ store, hiveRoot: f.hiveRoot, runFilesDir, now: () => at(1, 7, 20), processTable: async () => [], runner, releaseHookToken: (tk) => released.push(tk) });
  return { f, store, def, s, released, runFilesDir };
}

test('the token a runner reports is stored with its run while it runs, and released and cleared when the runner returns', LIMIT, async (t) => {
  let seen = null;
  const x = scheduled(t, async (job) => {
    job.onHookIdentity({ token: 'c'.repeat(32), agentId: AGENT, cwd: '/w' });
    seen = x.store.heldHookIdentities();
    return { run: headlessRun(), done: true, doneReason: null };
  });
  await x.s.tick();
  assert.deepEqual(seen.map((h) => h.token), ['c'.repeat(32)], 'stored while the run runs');
  assert.deepEqual(x.store.heldHookIdentities(), []);
  assert.equal(x.store.db.prepare('SELECT hook_token FROM scheduler_runs').get().hook_token, null, 'its stored copy cleared');
  assert.deepEqual(x.released, ['c'.repeat(32)]);
});

test('a surviving run that recovery records, or whose attempt it counts lost, has its token released and cleared; one that cannot be told keeps it', LIMIT, async (t) => {
  const recorded = scheduled(t, async () => { throw new Error('not started again'); });
  runRow(recorded.store, recorded.def, 'r-left', 'running', { token: 'd'.repeat(32), agentId: AGENT, cwd: '/w' });
  const files = headlessOutputFiles(recorded.runFilesDir, 'r-left.a1');
  fs.writeFileSync(files.stdout, `${JSON.stringify(SUCCESS)}\n`);
  fs.writeFileSync(files.stderr, '');
  fs.utimesSync(files.stdout, new Date(at(1, 7, 21)), new Date(at(1, 7, 21)));
  await recorded.s.tick();
  assert.deepEqual(recorded.released, ['d'.repeat(32)]);
  assert.deepEqual(recorded.store.heldHookIdentities(), []);

  const lost = scheduled(t, async (job) => { job.onHookIdentity({ token: 'f'.repeat(32), agentId: AGENT, cwd: '/w' }); return { run: headlessRun(), done: true, doneReason: null }; });
  runRow(lost.store, lost.def, 'r-left', 'running', { token: 'e'.repeat(32), agentId: AGENT, cwd: '/w' });
  await lost.s.tick();
  assert.deepEqual(lost.released, ['e'.repeat(32), 'f'.repeat(32)], 'the lost attempt\'s token, then attempt 2\'s when its runner returns');

  const last = scheduled(t, async () => { throw new Error('no attempt 3'); });
  runRow(last.store, last.def, 'r-left', 'running', { token: 'm'.repeat(32), agentId: AGENT, cwd: '/w' });
  last.store.db.prepare("UPDATE scheduler_runs SET attempt = 2 WHERE id = 'r-left'").run();
  await last.s.tick();
  assert.equal(last.store.runs()[0].state, 'failed', 'its last attempt lost, it is not started again');
  assert.deepEqual(last.released, ['m'.repeat(32)], 'and the lost attempt\'s token is let go');

  const unsure = scheduled(t, async () => { throw new Error('not started again'); });
  runRow(unsure.store, unsure.def, 'r-left', 'running', { token: 'g'.repeat(32), agentId: AGENT, cwd: '/w' });
  unsure.store.db.prepare("UPDATE scheduler_runs SET runner_pid = 99999, runner_pgid = 99999, runner_host = 'h', runner_marker = '--settings /x ' WHERE id = 'r-left'").run();
  const s2 = new Scheduler({ store: unsure.store, hiveRoot: unsure.f.hiveRoot, runFilesDir: unsure.runFilesDir, now: () => at(1, 7, 25), runner: async () => { throw new Error('no'); },
    processTable: async () => { throw new Error('ps timed out'); }, releaseHookToken: (tk) => unsure.released.push(tk) });
  await s2.tick();
  assert.deepEqual(unsure.released, [], 'a run that cannot be told is not closed');
  assert.deepEqual(unsure.store.heldHookIdentities().map((h) => h.token), ['g'.repeat(32)]);
});

test('the runner reports the identity it was issued to its run before the stream runs', LIMIT, async (t) => {
  const f = floor(t);
  const order = [];
  const seat = { hiveRoot: f.hiveRoot, settingsDir: path.join(f.base, 'settings'), hookRuntime: { dir: '/staged' }, enabledPlugins: {}, noPlugins: true,
    hookIdentity: (who) => ({ env: { HIVE_SOCK: '/s', AGENT_ID: who.agentId, HIVE_SPAWN_TOKEN: 'h'.repeat(32) }, token: 'h'.repeat(32), release: () => order.push('released') }) };
  const runner = R.headlessStreamRunner(seat, { runHeadlessStream: async () => { order.push('stream'); return { run: headlessRun(), done: true, doneReason: null }; } });
  await runner({ runId: 'r-1', taskId: 'daily-scan', slot: 's', attempt: 1, snapshot: taskDef(f), maxBudgetUsd: 1, onProcess: () => {}, onLaunch: () => {},
    onHookIdentity: (h) => order.push(`stored ${h.token.slice(0, 2)} ${h.agentId}`) });
  assert.deepEqual(order, [`stored hh ${AGENT}`, 'stream', 'released']);
});

// A scheduled CLI carries a hook identity only once that identity is stored with its run, so a restarted app can
// hold it again. When the store write fails, the token is let go and the run starts with no identity at all, its hooks
// failing open as when the app is closed; the run itself goes on.
function adapterRun(t, { failStore, dropStore }) {
  const x = scheduled(t, null);
  const logged = [];
  const issued = [];
  const seen = [];
  const seat = { hiveRoot: x.f.hiveRoot, settingsDir: path.join(x.f.base, 'settings'), hookRuntime: { dir: '/staged' }, enabledPlugins: {}, noPlugins: true,
    hookIdentity: (who) => { const id = { token: 'p'.repeat(32), released: 0 }; issued.push(id); return { env: { HIVE_SOCK: '/s', AGENT_ID: who.agentId, HIVE_SPAWN_TOKEN: id.token }, token: id.token, release: () => { id.released++; } }; } };
  const runner = R.headlessStreamRunner(seat, { runHeadlessStream: async (o) => {
    seen.push({ seatEnv: o.seatEnv, releasedBefore: issued[0].released, row: x.store.db.prepare('SELECT state, hook_token FROM scheduler_runs').get() });
    return { run: headlessRun(), done: true, doneReason: null };
  } });
  // A write that seems to succeed while the row does not keep the token.
  if (dropStore) x.store.db.exec("CREATE TRIGGER drop_hook AFTER UPDATE OF hook_token ON scheduler_runs WHEN NEW.hook_token IS NOT NULL BEGIN UPDATE scheduler_runs SET hook_token = NULL WHERE id = NEW.id; END;");
  if (failStore) x.store.db.exec("CREATE TRIGGER no_hook BEFORE UPDATE OF hook_token ON scheduler_runs WHEN NEW.hook_token IS NOT NULL BEGIN SELECT RAISE(ABORT, 'database is locked'); END;");
  const s = new Scheduler({ store: x.store, hiveRoot: x.f.hiveRoot, runFilesDir: x.runFilesDir, now: () => at(1, 7, 20), processTable: async () => [], runner,
    releaseHookToken: (tk) => x.released.push(tk), log: (e) => logged.push(e) });
  return { ...x, s, logged, issued, seen };
}

test('when the hook identity cannot be stored with its run, the run starts with no identity, its token let go, and is recorded', LIMIT, async (t) => {
  const x = adapterRun(t, { failStore: true });
  await x.s.tick();
  assert.equal(x.seen.length, 1, 'the run goes on');
  assert.equal(x.seen[0].seatEnv, undefined, 'no HIVE_SOCK, AGENT_ID or token reach the CLI');
  assert.equal(x.seen[0].releasedBefore, 1, 'the token is let go before the CLI starts');
  assert.equal(x.seen[0].row.hook_token, null);
  assert.equal(x.store.runs()[0].state, 'done', 'and it is recorded');
  assert.deepEqual(x.logged.filter((e) => e.kind === 'scheduler-hook-identity-not-stored').map((e) => e.runId), [x.store.runs()[0].id], 'said once');
});

test('when the hook identity is stored, the CLI starts with it and the row shows it while it runs', LIMIT, async (t) => {
  const x = adapterRun(t, { failStore: false });
  await x.s.tick();
  assert.deepEqual(Object.keys(x.seen[0].seatEnv).sort(), ['AGENT_ID', 'HIVE_SOCK', 'HIVE_SPAWN_TOKEN']);
  assert.equal(x.seen[0].releasedBefore, 0);
  assert.equal(x.seen[0].row.hook_token, 'p'.repeat(32), 'stored before the CLI starts');
  assert.equal(x.issued[0].released, 1, 'let go once the runner returns');
  assert.deepEqual(x.logged.filter((e) => e.kind === 'scheduler-hook-identity-not-stored'), []);
});

test('when the row does not show the identity after it was written, the run starts with no identity', LIMIT, async (t) => {
  const x = adapterRun(t, { dropStore: true });
  await x.s.tick();
  assert.equal(x.seen[0].seatEnv, undefined);
  assert.equal(x.seen[0].releasedBefore, 1);
  assert.equal(x.logged.filter((e) => e.kind === 'scheduler-hook-identity-not-stored').length, 1);
});
