'use strict';
// A Codex seat reports no OpenTelemetry, so the fleet snapshot's lastTool (read from telemetry spans) was always
// null for it. Its hooks do reach the app: every tool call sends a PreToolUse frame with the tool's name. The hook
// server now keeps the last tool each seat called from those frames, keyed by the seat the app spawned (a
// subagent's call counts for its seat), and the snapshot reads it when the seat has no spans.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');
const { withSeatSettings } = require('./seat-settings-dir.cjs');
const { allCommitsIdle } = loadTs('src/core/hiveCommit.ts');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { codexTestBase, jailHome, removeDir } = require('./codex-test-home.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');

async function server(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hooks-lasttool-'));
  t.after(async () => { await allCommitsIdle(); fs.rmSync(home, { recursive: true, force: true }); });
  const hive = withSeatSettings(new HiveManager(() => home));
  await hive.ensureAgent({ id: 'cx', name: 'Cx', provider: 'codex', cwd: home });
  const hooks = new HookServer(hive, () => null, () => ({ notifications: false }));
  const fire = (event, more = {}) => hooks.handle({ hive_seat_id: 'cx', agent_id: 'cx', session_id: 's', hook_event_name: event, ...more });
  return { hooks, fire };
}

test('the last tool a seat called is kept from its PreToolUse frames', async (t) => {
  const { hooks, fire } = await server(t);
  assert.equal(hooks.lastToolFor('cx'), undefined, 'none before any call');
  await fire('PreToolUse', { tool_name: 'shell', tool_input: { command: ['ls'] } });
  assert.equal(hooks.lastToolFor('cx'), 'shell');
  await fire('PreToolUse', { tool_name: 'apply_patch', tool_input: {} });
  assert.equal(hooks.lastToolFor('cx'), 'apply_patch');
});

test('other events leave it, and a subagent\'s call counts for its seat', async (t) => {
  const { hooks, fire } = await server(t);
  await fire('PreToolUse', { tool_name: 'shell' });
  await fire('PostToolUse', { tool_name: 'read_file' });
  await fire('Stop');
  assert.equal(hooks.lastToolFor('cx'), 'shell');
  await fire('PreToolUse', { agent_id: 'sub-1', tool_name: 'web_search' });
  assert.equal(hooks.lastToolFor('cx'), 'web_search');
  assert.equal(hooks.lastToolFor('sub-1'), undefined);
  await fire('PreToolUse', {});
  await fire('PreToolUse', { tool_name: '' });
  assert.equal(hooks.lastToolFor('cx'), 'web_search', 'a frame with no tool name, or an empty one, changes nothing');
});

// Only a seat the hive has registered is recorded, only by a frame whose token (if any) is that seat's own, and the
// name is cut short: a hand-made frame on the socket cannot set another seat's value or grow the record without bound.
async function scopedFloor(t) {
  const base = codexTestBase(t, 'mdlt-');
  jailHome(t, base);
  const harness = path.join(base, 'h');
  const work = path.join(base, 'work');
  for (const d of [harness, work]) fs.mkdirSync(d, { recursive: true });
  const hive = withSeatSettings(new HiveManager(() => harness));
  const runtime = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mdlt-rt-')));
  t.after(async () => { await allCommitsIdle(); removeDir(runtime); });
  hive.setHookRuntime(runtime);
  hive.ensureHive();
  const cx = await hive.ensureAgent({ id: 'cx', name: 'Cx', provider: 'claude', cwd: work }, { spawnId: 'pty-cx', scopedRoots: true });
  await hive.ensureAgent({ id: 'victim', name: 'Victim', provider: 'claude', cwd: work });
  const hooks = new HookServer(hive, () => null, () => ({ notifications: false }));
  return { hooks, token: cx.env.HIVE_SPAWN_TOKEN, work };
}

test('a frame carrying one seat\'s token sets nothing for another seat it names', async (t) => {
  const { hooks, token } = await scopedFloor(t);
  assert.ok(token);
  await hooks.handle({ hive_seat_id: 'victim', agent_id: 'victim', hive_spawn: token, session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: {} });
  assert.equal(hooks.lastToolFor('victim'), undefined);
  await hooks.handle({ hive_seat_id: 'cx', agent_id: 'cx', hive_spawn: token, session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} });
  assert.equal(hooks.lastToolFor('cx'), 'Bash', 'its own seat, with its own token');
});

test('frames naming ids the hive has not registered leave no record', async (t) => {
  const { hooks, fire } = await server(t);
  for (let i = 0; i < 50; i++) await fire('PreToolUse', { hive_seat_id: `ghost-${i}`, agent_id: `ghost-${i}`, tool_name: 'shell' });
  assert.equal(hooks.lastToolFor('ghost-0'), undefined);
  assert.equal(hooks.lastToolBySeat.size, 0);
});

test('a long tool name is cut to 80 characters', async (t) => {
  const { hooks, fire } = await server(t);
  await fire('PreToolUse', { tool_name: 'x'.repeat(500_000) });
  assert.equal(hooks.lastToolFor('cx'), 'x'.repeat(80));
});

test('a seat removed from the hive leaves the record at the next call recorded', async (t) => {
  const { hooks, token } = await scopedFloor(t);
  await hooks.handle({ hive_seat_id: 'cx', agent_id: 'cx', hive_spawn: token, session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} });
  assert.equal(hooks.lastToolFor('cx'), 'Bash');
  const hive = hooks.hive;
  const file = path.join(hive.root(), 'registry.json');
  const reg = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete reg.agents.cx;
  fs.writeFileSync(file, JSON.stringify(reg));
  await hooks.handle({ hive_seat_id: 'victim', agent_id: 'victim', session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} });
  assert.equal(hooks.lastToolBySeat.has('cx'), false, 'its entry is dropped');
  assert.equal(hooks.lastToolFor('victim'), 'Read');
});

// A seat spawned scoped holds a spawn token, and its real hooks always send it. Its last tool is then recorded only
// from a frame carrying a token the app holds for that seat. A seat spawned unscoped sends no token, and is recorded
// as before.
test('a scoped seat\'s last tool is recorded only from a frame carrying its own held token', async (t) => {
  const { hooks, token, work } = await scopedFloor(t);
  const hive = hooks.hive;
  // A second spawn of the seat, whose token is then released: the seat still holds the first.
  const second = await hive.ensureAgent({ id: 'cx', name: 'Cx', provider: 'claude', cwd: work }, { spawnId: 'pty-cx-2', scopedRoots: true });
  const released = second.env.HIVE_SPAWN_TOKEN;
  hive.retireSpawn('pty-cx-2');
  const otherSeat = (await hive.ensureAgent({ id: 'pam', name: 'Pam', provider: 'claude', cwd: work }, { spawnId: 'pty-pam', scopedRoots: true })).env.HIVE_SPAWN_TOKEN;
  const call = (tok, tool) => hooks.handle({ hive_seat_id: 'cx', agent_id: 'cx', ...(tok ? { hive_spawn: tok } : {}), session_id: 's', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: {} });
  await call(undefined, 'Missing');
  await call('f'.repeat(32), 'MadeUp');
  await call(released, 'Released');
  await call(otherSeat, 'OtherSeat');
  assert.equal(hooks.lastToolFor('cx'), undefined, 'none of those is recorded');
  await call(token, 'Own');
  assert.equal(hooks.lastToolFor('cx'), 'Own');
});

test('an unscoped seat, which sends no token, is recorded from its frames as before', async (t) => {
  const { hooks, work } = await scopedFloor(t);
  // Spawned with scoped roots off: the app holds a policy for the spawn, but no token.
  await hooks.hive.ensureAgent({ id: 'victim', name: 'Victim', provider: 'claude', cwd: work }, { spawnId: 'pty-victim', scopedRoots: false });
  await hooks.handle({ hive_seat_id: 'victim', agent_id: 'victim', session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: {} });
  assert.equal(hooks.lastToolFor('victim'), 'Grep');
});

// A scheduled run of an agent holds a token of its own. It is not the agent's seat, so it does not make an unscoped
// seat count as one that always sends a token: the seat's own tokenless calls are still recorded while the run is
// in flight.
test('an unscoped seat\'s last tool is still recorded while a scheduled run of its agent holds a token', async (t) => {
  const { hooks, work, token } = await scopedFloor(t);
  const hive = hooks.hive;
  await hive.ensureAgent({ id: 'victim', name: 'Victim', provider: 'claude', cwd: work }, { spawnId: 'pty-victim', scopedRoots: false });
  hive.scheduledHookIdentity({ agentId: 'victim', cwd: work, runId: 'r-1' });
  await hooks.handle({ hive_seat_id: 'victim', agent_id: 'victim', session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: {} });
  assert.equal(hooks.lastToolFor('victim'), 'Grep', 'its own tokenless call is recorded');
  // A scoped seat with a scheduled run in flight keeps its own rule.
  hive.scheduledHookIdentity({ agentId: 'cx', cwd: work, runId: 'r-2' });
  await hooks.handle({ hive_seat_id: 'cx', agent_id: 'cx', session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Missing', tool_input: {} });
  assert.equal(hooks.lastToolFor('cx'), undefined, 'a scoped seat still needs its own token');
  await hooks.handle({ hive_seat_id: 'cx', agent_id: 'cx', hive_spawn: token, session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Own', tool_input: {} });
  assert.equal(hooks.lastToolFor('cx'), 'Own');
});
