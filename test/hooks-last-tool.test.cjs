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
