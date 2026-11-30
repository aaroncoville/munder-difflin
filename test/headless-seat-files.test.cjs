'use strict';
// A headless seat can write the CLI's stdout and stderr to files of its launch's own in a private folder, instead of
// pipes the app holds, so the CLI's result outlives the app: a run that finishes while the app is closed can be read
// at the next start. The files are made new (never one already there, never through a link), readable by their owner
// only, and named by the launch key. Everything the pipes gave is kept: the output bound (checked on the files' size
// while the CLI runs, and when it ends), the timeout with its subprocess sweep, and the result read and judged the
// same way.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const H = loadTs('src/core/headlessSeat.ts');
const { stageHookRuntime } = loadTs('src/core/hookRuntime.ts');

const NODE_DIR = path.dirname(process.execPath);
const LIMIT = { timeout: 20_000 };

function floor(t, canned) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mdhf-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const hiveRoot = path.join(base, 'hive');
  fs.mkdirSync(path.join(hiveRoot, 'agents', 'ag1'), { recursive: true });
  const cwd = path.join(base, 'work');
  fs.mkdirSync(cwd);
  const settingsDir = path.join(base, 'app', 'seat-settings');
  const outputDir = path.join(base, 'app', 'run-output');
  fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  const hookRuntime = stageHookRuntime({
    dir: path.join(base, 'app', 'hook-runtime'), hiveRoot, platform: process.platform,
    launcher: { name: 'node-launcher', content: '#!/bin/sh\nexec node "$@"\n', mode: 0o755 },
    shim: { name: 'hive-hook.cjs', content: 'process.exit(0);\n', mode: 0o644 },
  });
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  const cli = path.join(bin, 'claude');
  fs.copyFileSync(path.join(__dirname, 'headless-claude-stub.cjs'), cli);
  fs.chmodSync(cli, 0o755);
  fs.writeFileSync(path.join(bin, 'canned.json'), JSON.stringify(canned));
  const opts = (more = {}) => ({
    prompt: 'Say ok.', hiveRoot, agentId: 'ag1', cwd, settingsDir, hookRuntime, cliPath: cli,
    parentEnv: { HOME: base, PATH: `${NODE_DIR}:/usr/bin:/bin`, USER: 'someone', LANG: 'en_US.UTF-8' },
    enabledPlugins: { 'p@m': false }, managedSettingsFile: path.join(base, 'managed', 'managed-settings.json'),
    outputDir, launchKey: 'r-1.a1', ...more,
  });
  return { base, outputDir, opts, bin };
}

const SUCCESS = { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's-1', total_cost_usd: 0.0042 };

test('Given an output folder, when the seat runs, then the CLI writes its stdout and stderr to new files of the launch\'s own, readable by their owner only, and the result is read from them', LIMIT, async (t) => {
  const f = floor(t, { stdout: `${JSON.stringify(SUCCESS)}\n`, stderr: 'a warning\n' });
  const r = await H.runHeadlessSeat(f.opts());
  assert.equal(r.ok, true, r.error);
  assert.equal(r.totalCostUsd, 0.0042);
  assert.equal(r.stderr, 'a warning\n');
  const files = H.headlessOutputFiles(f.outputDir, 'r-1.a1');
  assert.deepEqual(files, { stdout: path.join(f.outputDir, 'r-1.a1.stdout'), stderr: path.join(f.outputDir, 'r-1.a1.stderr') });
  assert.equal(fs.readFileSync(files.stdout, 'utf8'), `${JSON.stringify(SUCCESS)}\n`);
  for (const p of Object.values(files)) assert.equal(fs.statSync(p).mode & 0o777, 0o600, p);
});

test('Given an output file already there, or a link in its place, when the seat runs, then the CLI is not started and the file is left as it was', LIMIT, async (t) => {
  const f = floor(t, { stdout: `${JSON.stringify(SUCCESS)}\n` });
  const files = H.headlessOutputFiles(f.outputDir, 'r-1.a1');
  fs.writeFileSync(files.stdout, 'earlier');
  const r = await H.runHeadlessSeat(f.opts());
  assert.equal(r.ok, false);
  assert.match(r.error, /output file/);
  assert.equal(fs.existsSync(path.join(f.bin, 'record.json')), false, 'the CLI was not started');
  assert.equal(fs.readFileSync(files.stdout, 'utf8'), 'earlier');
  const g = floor(t, { stdout: '' });
  const target = path.join(g.base, 'elsewhere');
  fs.writeFileSync(target, 'keep');
  fs.symlinkSync(target, H.headlessOutputFiles(g.outputDir, 'r-1.a1').stderr);
  const r2 = await H.runHeadlessSeat(g.opts());
  assert.equal(r2.ok, false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
});

test('Given an output folder but no launch key, when the launch is built, then it is refused', (t) => {
  const f = floor(t, { stdout: '' });
  assert.throws(() => H.buildHeadlessLaunch(f.opts({ launchKey: undefined })), /launch key/);
});

test('Given a CLI that writes past the output bound to its file and keeps running, when the seat runs, then it is killed and the run fails saying so', LIMIT, async (t) => {
  const f = floor(t, { stdout: 'x'.repeat(5000), hang: true });
  const began = Date.now();
  const r = await H.runHeadlessSeat(f.opts({ maxOutputBytes: 1000, processPollMs: 50 }));
  assert.ok(Date.now() - began < 3000, 'killed while running, not when it would have exited (after 5 s)');
  assert.equal(r.ok, false);
  assert.match(r.error, /stdout passed the output bound of 1000 bytes/);
  assert.ok(r.stdout.length <= 1000, 'no more than the bound is read back');
});

test('Given a CLI that writes past the output bound and exits at once, when the seat runs, then the run still fails saying so', LIMIT, async (t) => {
  const f = floor(t, { stdout: `${'x'.repeat(5000)}\n${JSON.stringify(SUCCESS)}\n` });
  const r = await H.runHeadlessSeat(f.opts({ maxOutputBytes: 1000 }));
  assert.equal(r.ok, false);
  assert.match(r.error, /stdout passed the output bound/);
});

test('Given a CLI writing to its files that hangs, when its timeout expires, then the run is timed out as with pipes', LIMIT, async (t) => {
  const f = floor(t, { stdout: '', hang: true });
  const r = await H.runHeadlessSeat(f.opts({ timeoutMs: 300, killGraceMs: 200, processTable: async () => [] }));
  assert.equal(r.timedOut, true);
  assert.match(r.error, /timed out/);
});

test('Given the output of a CLI that has gone, with no exit code, when it is judged, then a complete success result is a success and anything else is not', () => {
  const ok = H.judgeHeadlessOutput({ stdout: `${JSON.stringify(SUCCESS)}\n`, exitCode: null, signal: null, exitKnown: false });
  assert.equal(ok.ok, true);
  assert.equal(ok.totalCostUsd, 0.0042);
  const cut = H.judgeHeadlessOutput({ stdout: '{"type":"result","sub', exitCode: null, signal: null, exitKnown: false });
  assert.equal(cut.ok, false);
  assert.equal(cut.complete, false, 'no complete result');
  const failed = H.judgeHeadlessOutput({ stdout: `${JSON.stringify({ ...SUCCESS, is_error: true, subtype: 'error_during_execution' })}\n`, exitCode: null, signal: null, exitKnown: false });
  assert.equal(failed.ok, false);
  assert.equal(failed.complete, true);
});

test('Given a restrictive umask, when the seat makes its output files, then they are still readable and writable by their owner', LIMIT, async (t) => {
  const f = floor(t, { stdout: `${JSON.stringify(SUCCESS)}\n` });
  const old = process.umask(0o377);
  let r;
  try { r = await H.runHeadlessSeat(f.opts()); } finally { process.umask(old); }
  assert.equal(r.ok, true, r.error);
  assert.equal(fs.statSync(H.headlessOutputFiles(f.outputDir, 'r-1.a1').stdout).mode & 0o777, 0o600);
});

test('Given a file that cannot be opened for another reason than being missing, when it is read back, then the reader says it is unreadable, not empty', (t) => {
  const f = floor(t, { stdout: '' });
  const p = path.join(f.outputDir, 'locked');
  fs.writeFileSync(p, 'x');
  fs.chmodSync(p, 0o000);
  t.after(() => { try { fs.chmodSync(p, 0o600); } catch { /* removed with its folder */ } });
  const r = H.readBounded(p, 100);
  assert.equal(r.missing, false);
  assert.match(r.error ?? '', /EACCES/);
  const gone = H.readBounded(path.join(f.outputDir, 'nothing'), 100);
  assert.equal(gone.missing, true);
  assert.equal(gone.error, null);
});
