'use strict';
/**
 * A scheduled run's CLI gets the hive socket, its agent's id and a spawn token of its own while the app runs, so the
 * app's hook gates apply to it: halt and pause, the operator's tool gate, the scoped write check and the heavy-job
 * lock. It is not the agent's interactive seat, so its calls change none of that seat's state: not its recorded
 * session (which the seat resumes), its queued steering, standing goal, mail line, idle notice or card events. In the
 * heavy-job lock it is a holder of its own. A call is a scheduled run's only while the app holds its token as one:
 * a token it does not hold (made up, revoked when the run ended, or issued before a restart) is an unknown token,
 * judged exactly as before.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');
const { codexTestBase, jailHome, removeDir } = require('./codex-test-home.cjs');
const { withSeatSettings } = require('./seat-settings-dir.cjs');
const { allCommitsIdle } = loadTs('src/core/hiveCommit.ts');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const { seatGate } = loadTs('src/core/writeRoots.ts');
const { ControlRegistry } = loadTs('src/core/control.ts');
const { HeavyJobLock } = loadTs('src/core/heavyJob.ts');

async function floor(t) {
  const base = codexTestBase(t, 'mdsh-');
  jailHome(t, base);
  const harness = path.join(base, 'h');
  const work = path.join(base, 'work');
  for (const d of [harness, work]) fs.mkdirSync(d, { recursive: true });
  const hive = withSeatSettings(new HiveManager(() => harness));
  const runtime = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mdsh-rt-')));
  t.after(async () => { await allCommitsIdle(); removeDir(runtime); });
  hive.setHookRuntime(runtime);
  hive.ensureHive();
  await hive.ensureAgent({ id: 'jim', name: 'Jim', provider: 'claude', cwd: work });
  await hive.ensureAgent({ id: 'pam', name: 'Pam', provider: 'claude', cwd: work });
  const root = hive.root();
  const control = new ControlRegistry();
  const events = [];
  const sent = [];
  const server = new HookServer(hive, () => ({ send: (...a) => sent.push(a) }), () => ({ notifications: false, scopedRoots: true }), control, undefined,
    () => 'Standing goal text', (agentId, event) => events.push([agentId, event]));
  server.setWriteGate((seat, token) => seatGate(hive.root(), seat, token, (tk) => hive.spawnPolicy(tk), () => undefined));
  const lock = new HeavyJobLock({ limit: () => 1 });
  server.setHeavyLock(lock);
  const frame = (event, token, more = {}) => server.handle({ hive_seat_id: 'jim', agent_id: 'jim', cwd: work, session_id: 's-sched', hook_event_name: event, ...(token ? { hive_spawn: token } : {}), ...more });
  const write = (token, file_path) => frame('PreToolUse', token, { tool_name: 'Write', tool_input: { file_path, content: 'x' } });
  return { base, root, work, hive, control, events, sent, lock, server, frame, write };
}

const denied = (r) => r?.hookSpecificOutput?.permissionDecision === 'deny';

test('a scheduled run is given the hive socket, its agent\'s id and a scheduled spawn token of its own', async (t) => {
  const f = await floor(t);
  const id = f.hive.scheduledHookIdentity({ agentId: 'jim', cwd: f.work, runId: 'r-1' });
  assert.equal(id.env.HIVE_SOCK, f.hive.sockPath());
  assert.equal(id.env.AGENT_ID, 'jim');
  assert.match(id.env.HIVE_SPAWN_TOKEN, /^[0-9a-f]{32}$/);
  const other = f.hive.scheduledHookIdentity({ agentId: 'jim', cwd: f.work, runId: 'r-2' });
  assert.notEqual(other.env.HIVE_SPAWN_TOKEN, id.env.HIVE_SPAWN_TOKEN, 'one per run');
  assert.equal(f.hive.scheduledRunSeat().hookIdentity({ agentId: 'jim', cwd: f.work, runId: 'r-3' }).env.AGENT_ID, 'jim', 'the scheduled seat carries it');
});

test('a scheduled run\'s writes are judged by its own roots, a refused one as a normal hook deny; once its token is revoked it is an unknown token', async (t) => {
  const f = await floor(t);
  const id = f.hive.scheduledHookIdentity({ agentId: 'jim', cwd: f.work, runId: 'r-1' });
  const token = id.env.HIVE_SPAWN_TOKEN;
  const outside = path.join(f.root, 'agents', 'pam', 'outbox', 'x.json');
  const r = await f.write(token, outside);
  assert.ok(denied(r), 'another agent\'s outbox is refused');
  assert.equal(r.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(denied(await f.write(token, path.join(f.root, 'agents', 'jim', 'notes.md'))), false, 'its own folder');
  assert.equal(denied(await f.write(token, path.join(f.work, 'out.md'))), false, 'its working folder');
  id.release();
  assert.ok(denied(await f.write(token, outside)), 'revoked (or issued before a restart): refused, as any token the app does not hold');
  assert.ok(denied(await f.write(token, path.join(f.work, 'out.md'))), 'judged as an unknown token, not by the run\'s roots');
});

for (const made of ['sched-0123456789abcdef0123456789abcdef', '0123456789abcdef0123456789abcdef']) {
  test(`a made-up token (${made.slice(0, 6)}...) is refused a protected write, whatever it looks like`, async (t) => {
    const f = await floor(t);
    assert.ok(denied(await f.write(made, path.join(f.root, 'agents', 'pam', 'outbox', 'x.json'))));
    assert.ok(denied(await f.write(made, path.join(f.work, 'out.md'))), 'the same answer as any unknown token');
  });
}

test('a token the app does not hold as a scheduled run\'s (made up, or released) gets the seat\'s own handling and no holder of its own', async (t) => {
  const f = await floor(t);
  const id = f.hive.scheduledHookIdentity({ agentId: 'jim', cwd: f.work, runId: 'r-1' });
  id.release();
  for (const token of ['sched-0123456789abcdef0123456789abcdef', id.env.HIVE_SPAWN_TOKEN]) {
    f.hive.recordSession('jim', 's-interactive');
    await f.frame('SessionStart', token);
    assert.equal(f.hive.lastSession('jim'), 's-sched', 'handled as the seat, as before this change');
    assert.ok(f.events.length > 0, 'seat events as before');
    f.events.length = 0;
    await f.frame('PreToolUse', token, { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 'u1' });
    assert.deepEqual(f.lock.snapshot().map((h) => h.agentId), ['jim'], 'held as the seat, not as a holder of its own');
    await f.frame('Stop', undefined);
    assert.deepEqual(f.lock.snapshot(), [], 'and freed with the seat\'s turn');
  }
});

test('a scheduled run\'s hooks leave its agent\'s interactive seat alone: session, steering, goal, mail line, notices and card events', async (t) => {
  const f = await floor(t);
  f.hive.recordSession('jim', 's-interactive');
  f.control.steer('jim', 'operator note');
  const token = f.hive.scheduledHookIdentity({ agentId: 'jim', cwd: f.work, runId: 'r-1' }).env.HIVE_SPAWN_TOKEN;
  const answers = [];
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Notification', 'Stop']) {
    answers.push(await f.frame(ev, token, { tool_name: 'Read', tool_input: { file_path: path.join(f.work, 'a') }, transcript_path: '/x/t.jsonl' }));
  }
  assert.equal(f.hive.lastSession('jim'), 's-interactive', 'the seat resumes its own session');
  assert.equal(f.control.takeSteer('jim'), 'operator note', 'its steering is still queued for it');
  assert.ok(answers.every((a) => !a?.hookSpecificOutput?.additionalContext), 'no goal, steer or mail line given to the scheduled run');
  assert.deepEqual(f.events, [], 'no card or wake events');
  assert.deepEqual(f.sent, [], 'nothing sent to the window');
});

test('the operator\'s halt and tool gate for the agent apply to its scheduled run', async (t) => {
  const f = await floor(t);
  const token = f.hive.scheduledHookIdentity({ agentId: 'jim', cwd: f.work, runId: 'r-1' }).env.HIVE_SPAWN_TOKEN;
  f.control.gateTool('jim', 'WebFetch', true);
  assert.ok(denied(await f.frame('PreToolUse', token, { tool_name: 'WebFetch', tool_input: {} })));
  f.control.halt('jim');
  assert.equal((await f.frame('PreToolUse', token, { tool_name: 'Read', tool_input: {} })).continue, false);
});

test('in the heavy-job lock a scheduled run is a holder of its own: gated, and neither taking nor freeing its seat\'s hold', async (t) => {
  const f = await floor(t);
  const token = f.hive.scheduledHookIdentity({ agentId: 'jim', cwd: f.work, runId: 'r-1' }).env.HIVE_SPAWN_TOKEN;
  const suite = { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 'u1' };
  assert.equal(denied(await f.frame('PreToolUse', undefined, suite)), false, 'the interactive seat takes the slot');
  assert.ok(denied(await f.frame('PreToolUse', token, { ...suite, tool_use_id: 'u2' })), 'the scheduled run is refused while the seat holds it');
  await f.frame('Stop', token);
  assert.deepEqual(f.lock.snapshot().map((h) => h.agentId), ['jim'], 'the scheduled run\'s turn ending frees nothing of the seat\'s');
  await f.frame('Stop', undefined);
  assert.deepEqual(f.lock.snapshot(), []);
  assert.equal(denied(await f.frame('PreToolUse', token, { ...suite, tool_use_id: 'u3' })), false);
  const [held] = f.lock.snapshot();
  assert.notEqual(held.agentId, 'jim');
  assert.match(held.agentId, /^jim~scheduled-[0-9a-f]{8}$/);
  assert.equal(held.agentId.includes(token.slice(6, 14)), false, 'the holder name does not show the token');
  await f.frame('Stop', undefined);
  assert.equal(f.lock.snapshot().length, 1, 'the seat\'s turn ending frees nothing of the scheduled run\'s');
  await f.frame('Stop', token);
  assert.deepEqual(f.lock.snapshot(), []);
});

test('a held scheduled token sent from another seat is not that run\'s: the seat\'s own handling applies', async (t) => {
  const f = await floor(t);
  const token = f.hive.scheduledHookIdentity({ agentId: 'jim', cwd: f.work, runId: 'r-1' }).env.HIVE_SPAWN_TOKEN;
  f.hive.recordSession('pam', 's-pam');
  await f.server.handle({ hive_seat_id: 'pam', agent_id: 'pam', session_id: 's-other', hook_event_name: 'SessionStart', hive_spawn: token });
  assert.equal(f.hive.lastSession('pam'), 's-other', 'handled as pam\'s seat, not as jim\'s scheduled run');
  assert.ok(denied(await f.server.handle({ hive_seat_id: 'pam', agent_id: 'pam', cwd: f.work, hive_spawn: token, session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(f.work, 'x'), content: 'x' } })), 'and its write refused, the token being another agent\'s');
});

test('a seat\'s own spawn token, held but not a scheduled run\'s, gets the seat\'s own handling', async (t) => {
  const f = await floor(t);
  const inj = await f.hive.ensureAgent({ id: 'jim', name: 'Jim', provider: 'claude', cwd: f.work }, { spawnId: 'pty-jim', scopedRoots: true });
  const token = inj.env.HIVE_SPAWN_TOKEN;
  assert.ok(token, 'a scoped seat has a token');
  f.hive.recordSession('jim', 's-interactive');
  await f.frame('SessionStart', token);
  assert.equal(f.hive.lastSession('jim'), 's-sched', 'its session is recorded, as any seat\'s');
  await f.frame('PreToolUse', token, { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 'u1' });
  assert.deepEqual(f.lock.snapshot().map((h) => h.agentId), ['jim']);
});
